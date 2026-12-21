// Tauri-free logic: folder scan, tag + cover reading, online cover lookup.
use lofty::{file::{AudioFile, TaggedFileExt}, picture::PictureType, probe::Probe, tag::Accessor};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{fs, path::Path, time::Duration};
use walkdir::WalkDir;

const EXTS: [&str; 7] = ["mp3", "flac", "m4a", "wav", "ogg", "opus", "aac"];

#[derive(Serialize, Clone)]
pub struct TrackInfo {
    pub path: String,
    pub file_name: String,
    pub folder: String,
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    /// cached path of usable embedded art
    pub art: Option<String>,
    /// embedded art exists but looks like a video thumbnail (wide / tiny)
    pub bad_art: bool,
    pub duration: f64,
}

#[derive(Serialize)]
pub struct Found {
    pub path: String,
    pub index: usize,
}

fn hex(data: &[u8]) -> String {
    Sha256::digest(data).iter().take(8).map(|b| format!("{b:02x}")).collect()
}

fn sniff_ext(d: &[u8]) -> &'static str {
    if d.starts_with(&[0xFF, 0xD8]) {
        "jpg"
    } else if d.starts_with(&[0x89, b'P', b'N', b'G']) {
        "png"
    } else if d.len() > 12 && &d[8..12] == b"WEBP" {
        "webp"
    } else {
        "img"
    }
}

fn save_art(cache: &Path, data: &[u8]) -> Option<String> {
    let p = cache.join(format!("{}.{}", hex(data), sniff_ext(data)));
    if !p.exists() {
        fs::write(&p, data).ok()?;
    }
    Some(p.to_string_lossy().into_owned())
}

fn read_track(p: &Path, cache: &Path) -> TrackInfo {
    let name = |s: Option<&std::ffi::OsStr>| s.map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let mut t = TrackInfo {
        path: p.to_string_lossy().into_owned(),
        file_name: name(p.file_stem()),
        folder: name(p.parent().and_then(|d| d.file_name())),
        title: None,
        artist: None,
        album: None,
        art: None,
        bad_art: false,
        duration: 0.0,
    };
    let tf = Probe::open(p).ok().and_then(|pr| pr.read().ok());
    if let Some(tf) = tf {
        t.duration = tf.properties().duration().as_secs_f64();
        if let Some(tag) = tf.primary_tag().or_else(|| tf.first_tag()) {
            let clean = |s: Option<std::borrow::Cow<'_, str>>| s.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
            t.title = clean(tag.title());
            t.artist = clean(tag.artist());
            t.album = clean(tag.album());
            let pics = tag.pictures();
            let pic = pics.iter().find(|x| x.pic_type() == PictureType::CoverFront).or_else(|| pics.first());
            if let Some(pic) = pic {
                match imagesize::blob_size(pic.data()) {
                    Ok(sz) => {
                        let ratio = sz.width as f64 / sz.height.max(1) as f64;
                        if ratio > 1.4 || ratio < 0.7 || sz.width < 300 {
                            t.bad_art = true; // 16:9 YouTube thumbnail or tiny
                        } else {
                            t.art = save_art(cache, pic.data());
                        }
                    }
                    Err(_) => t.bad_art = true,
                }
            }
        }
    }
    t
}

pub fn scan(root: &Path, cache: &Path) -> Vec<TrackInfo> {
    let mut v: Vec<TrackInfo> = WalkDir::new(root)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_file())
        .filter(|e| {
            let x = e.path().extension().and_then(|x| x.to_str()).unwrap_or("").to_lowercase();
            EXTS.contains(&x.as_str())
        })
        .map(|e| read_track(e.path(), cache))
        .collect();
    v.sort_by(|a, b| a.path.to_lowercase().cmp(&b.path.to_lowercase()));
    v
}

// ---------- online cover lookup ----------
fn norm(s: &str) -> String {
    s.chars().filter(|c| c.is_alphanumeric()).flat_map(|c| c.to_lowercase()).collect()
}
fn like(a: &str, b: &str) -> bool {
    let (a, b) = (norm(a), norm(b));
    !a.is_empty() && !b.is_empty() && (a.contains(&b) || b.contains(&a))
}

async fn itunes(c: &reqwest::Client, artist: &str, title: &str) -> Vec<String> {
    let term = format!("{artist} {title}");
    let Ok(r) = c
        .get("https://itunes.apple.com/search")
        .query(&[("term", term.as_str()), ("entity", "song"), ("limit", "8")])
        .send()
        .await
    else {
        return vec![];
    };
    let Ok(j) = r.json::<serde_json::Value>().await else { return vec![] };
    let mut out = vec![];
    for x in j["results"].as_array().cloned().unwrap_or_default() {
        let a_ok = artist.is_empty() || like(x["artistName"].as_str().unwrap_or(""), artist);
        let t_ok = like(x["trackName"].as_str().unwrap_or(""), title);
        if a_ok && t_ok {
            if let Some(u) = x["artworkUrl100"].as_str() {
                let u = u.replace("100x100bb", "600x600bb");
                if !out.contains(&u) {
                    out.push(u);
                }
            }
        }
    }
    out
}

async fn musicbrainz(c: &reqwest::Client, artist: &str, release: &str) -> Vec<String> {
    if artist.is_empty() || release.is_empty() {
        return vec![];
    }
    let q = format!("artist:\"{artist}\" AND release:\"{release}\"");
    let Ok(r) = c
        .get("https://musicbrainz.org/ws/2/release/")
        .query(&[("query", q.as_str()), ("fmt", "json"), ("limit", "5")])
        .send()
        .await
    else {
        return vec![];
    };
    let Ok(j) = r.json::<serde_json::Value>().await else { return vec![] };
    j["releases"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|x| x["id"].as_str())
                .map(|id| format!("https://coverartarchive.org/release/{id}/front-500"))
                .collect()
        })
        .unwrap_or_default()
}

/// Finds cover art online. `attempt` is the candidate index to start from
/// (0 first time; previous index + 1 for "wrong art, try again").
pub async fn fetch_art(artist: &str, title: &str, album: &str, attempt: usize, cache: &Path) -> Option<Found> {
    let key = format!("{}|{}|{}", norm(artist), norm(title), attempt);
    let stem = hex(key.as_bytes());
    let none = cache.join(format!("{stem}.none"));
    let hit = |idx: usize| cache.join(format!("{stem}-{idx}.jpg"));
    for i in attempt..attempt + 12 {
        if hit(i).exists() {
            return Some(Found { path: hit(i).to_string_lossy().into_owned(), index: i });
        }
    }
    if none.exists() {
        return None;
    }

    let c = reqwest::Client::builder()
        .user_agent("vivarium/0.1 (personal music player)")
        .timeout(Duration::from_secs(10))
        .build()
        .ok()?;
    let mut urls = itunes(&c, artist, title).await;
    let rel = if album.is_empty() { title } else { album };
    urls.extend(musicbrainz(&c, artist, rel).await);
    if urls.is_empty() && attempt == 0 {
        let _ = fs::write(&none, b"");
        return None;
    }
    for (i, u) in urls.iter().enumerate().skip(attempt) {
        let Ok(resp) = c.get(u).send().await else { continue };
        if !resp.status().is_success() {
            continue;
        }
        let Ok(bytes) = resp.bytes().await else { continue };
        if bytes.len() < 2000 {
            continue;
        }
        let p = hit(i);
        if fs::write(&p, &bytes).is_ok() {
            return Some(Found { path: p.to_string_lossy().into_owned(), index: i });
        }
    }
    None
}

pub fn import_art(src: &Path, cache: &Path) -> Result<String, String> {
    let data = fs::read(src).map_err(|e| e.to_string())?;
    save_art(cache, &data).ok_or_else(|| "could not save image".into())
}

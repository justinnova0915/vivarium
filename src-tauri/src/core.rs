use image::{imageops, DynamicImage, ImageFormat, RgbImage};
use lofty::{
    file::{AudioFile, TaggedFileExt},
    picture::PictureType,
    probe::Probe,
    tag::Accessor,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, fs, path::Path, time::Duration};
use walkdir::WalkDir;

const EXTS: [&str; 7] = ["mp3", "flac", "m4a", "wav", "ogg", "opus", "aac"];

#[derive(Serialize, Deserialize, Clone)]
pub struct TrackInfo {
    pub path: String,
    pub file_name: String,
    pub folder: String,
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    #[serde(default)]
    pub disc: Option<u32>,
    #[serde(default)]
    pub track: Option<u32>,
    #[serde(default)]
    pub discography_checked: bool,
    pub art: Option<String>,
    pub bad_art: bool,
    pub duration: f64,
}

#[derive(Serialize)]
pub struct Found {
    pub path: String,
    pub index: usize,
}

fn hex(data: &[u8]) -> String {
    Sha256::digest(data)
        .iter()
        .take(8)
        .map(|b| format!("{b:02x}"))
        .collect()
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

fn band_flatness(img: &RgbImage, x0: u32, x1: u32) -> f64 {
    const GRID_X: u32 = 24;
    const GRID_Y: u32 = 24;
    if x1 <= x0 || img.height() == 0 {
        return f64::INFINITY;
    }

    let width = x1 - x0;
    let mut samples = Vec::with_capacity((GRID_X * GRID_Y) as usize);
    let mut sums = [0.0_f64; 3];
    for gy in 0..GRID_Y {
        let y = ((gy * (img.height() - 1)) / (GRID_Y - 1).max(1)).min(img.height() - 1);
        for gx in 0..GRID_X {
            let x = x0 + ((gx * (width - 1)) / (GRID_X - 1).max(1)).min(width - 1);
            let px = img.get_pixel(x, y).0;
            for c in 0..3 {
                sums[c] += px[c] as f64;
            }
            samples.push(px);
        }
    }

    let count = samples.len() as f64;
    let means = [sums[0] / count, sums[1] / count, sums[2] / count];
    let deviation: f64 = samples
        .iter()
        .map(|px| (0..3).map(|c| (px[c] as f64 - means[c]).abs()).sum::<f64>() / 3.0)
        .sum();
    deviation / count
}

fn safe_center_square_crop(img: &RgbImage) -> bool {
    let (width, height) = img.dimensions();
    if height < 300 || (width as f64) / (height as f64) < 1.4 {
        return false;
    }
    let side = (width - height) / 2;
    if side < (height / 12).max(12) {
        return false;
    }
    const MAX_FLATNESS: f64 = 10.0;
    band_flatness(img, 0, side) <= MAX_FLATNESS
        && band_flatness(img, width - side, width) <= MAX_FLATNESS
}

fn save_embedded_art(cache: &Path, data: &[u8]) -> Option<String> {
    let Ok(decoded) = image::load_from_memory(data) else {
        return save_art(cache, data);
    };
    let (width, height) = (decoded.width(), decoded.height());
    if width > height && safe_center_square_crop(&decoded.to_rgb8()) {
        let x = (width - height) / 2;
        let square = imageops::crop_imm(&decoded, x, 0, height, height).to_image();
        let mut png = std::io::Cursor::new(Vec::new());
        DynamicImage::ImageRgba8(square)
            .write_to(&mut png, ImageFormat::Png)
            .ok()?;
        return save_art(cache, png.get_ref());
    }
    save_art(cache, data)
}

fn dedupe_artists(raw: &str) -> String {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for part in raw.split(',') {
        let clean = part.trim();
        if clean.is_empty() {
            continue;
        }
        if seen.insert(clean.to_lowercase()) {
            out.push(clean);
        }
    }
    out.join(", ")
}

fn read_track(p: &Path, cache: &Path) -> TrackInfo {
    let name = |s: Option<&std::ffi::OsStr>| {
        s.map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default()
    };
    let mut t = TrackInfo {
        path: p.to_string_lossy().into_owned(),
        file_name: name(p.file_stem()),
        folder: name(p.parent().and_then(|d| d.file_name())),
        title: None,
        artist: None,
        album: None,
        disc: None,
        track: None,
        discography_checked: false,
        art: None,
        bad_art: false,
        duration: 0.0,
    };
    let tf = Probe::open(p).ok().and_then(|pr| pr.read().ok());
    if let Some(tf) = tf {
        t.duration = tf.properties().duration().as_secs_f64();
        if let Some(tag) = tf.primary_tag().or_else(|| tf.first_tag()) {
            let clean = |s: Option<std::borrow::Cow<'_, str>>| {
                s.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
            };
            t.title = clean(tag.title());
            t.artist = clean(tag.artist()).map(|s| dedupe_artists(&s));
            t.album = clean(tag.album());
            t.disc = tag.disk();
            t.track = tag.track();
            let pics = tag.pictures();
            let pic = pics
                .iter()
                .find(|x| x.pic_type() == PictureType::CoverFront)
                .or_else(|| pics.first());
            if let Some(pic) = pic {
                match imagesize::blob_size(pic.data()) {
                    Ok(sz) => {
                        let ratio = sz.width as f64 / sz.height.max(1) as f64;
                        if ratio < 0.7 || sz.width < 300 || sz.height < 300 {
                            t.bad_art = true;
                        } else {
                            t.art = save_embedded_art(cache, pic.data());
                            t.bad_art = t.art.is_none();
                        }
                    }
                    Err(_) => t.bad_art = true,
                }
            }
        }
    }
    t
}

/// Shared track comparator: album -> disc -> track -> file path.
pub fn compare_tracks(a: &TrackInfo, b: &TrackInfo) -> std::cmp::Ordering {
    let a_album = a.album.as_deref().unwrap_or("").to_lowercase();
    let b_album = b.album.as_deref().unwrap_or("").to_lowercase();

    a_album
        .cmp(&b_album)
        .then_with(|| a.disc.unwrap_or(u32::MAX).cmp(&b.disc.unwrap_or(u32::MAX)))
        .then_with(|| a.track.unwrap_or(u32::MAX).cmp(&b.track.unwrap_or(u32::MAX)))
        .then_with(|| a.path.to_lowercase().cmp(&b.path.to_lowercase()))
}

pub fn scan(root: &Path, cache: &Path) -> Vec<TrackInfo> {
    let mut v: Vec<TrackInfo> = WalkDir::new(root)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_file())
        .filter(|e| {
            let x = e
                .path()
                .extension()
                .and_then(|x| x.to_str())
                .unwrap_or("")
                .to_lowercase();
            EXTS.contains(&x.as_str())
        })
        .map(|e| read_track(e.path(), cache))
        .collect();
    v.sort_by(compare_tracks);
    v
}

fn norm(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

fn like(a: &str, b: &str) -> bool {
    let (a, b) = (norm(a), norm(b));
    !a.is_empty() && !b.is_empty() && (a.contains(&b) || b.contains(&a))
}

fn mb_client() -> Option<reqwest::Client> {
    reqwest::Client::builder()
        .user_agent("vivarium/0.5 (personal music player)")
        .timeout(Duration::from_secs(10))
        .build()
        .ok()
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
    let Ok(j) = r.json::<serde_json::Value>().await else {
        return vec![];
    };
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
    let Ok(j) = r.json::<serde_json::Value>().await else {
        return vec![];
    };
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

pub async fn fetch_art(
    artist: &str,
    title: &str,
    album: &str,
    attempt: usize,
    cache: &Path,
) -> Option<Found> {
    let key = format!("{}|{}|{}", norm(artist), norm(title), attempt);
    let stem = hex(key.as_bytes());
    let none = cache.join(format!("{stem}.none"));
    let hit = |idx: usize| cache.join(format!("{stem}-{idx}.jpg"));
    for i in attempt..attempt + 12 {
        if hit(i).exists() {
            return Some(Found {
                path: hit(i).to_string_lossy().into_owned(),
                index: i,
            });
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
        let Ok(resp) = c.get(u).send().await else {
            continue;
        };
        if !resp.status().is_success() {
            continue;
        }
        let Ok(bytes) = resp.bytes().await else {
            continue;
        };
        if bytes.len() < 2000 {
            continue;
        }
        let p = hit(i);
        if fs::write(&p, &bytes).is_ok() {
            return Some(Found {
                path: p.to_string_lossy().into_owned(),
                index: i,
            });
        }
    }
    None
}

pub fn import_art(src: &Path, cache: &Path) -> Result<String, String> {
    let data = fs::read(src).map_err(|e| e.to_string())?;
    save_art(cache, &data).ok_or_else(|| "could not save image".into())
}

enum ItunesDiscogResult {
    Found {
        album: String,
        disc: Option<u32>,
        track: Option<u32>,
    },
    Miss,
    RateLimited,
}

async fn itunes_discography(
    c: &reqwest::Client,
    artist: &str,
    title: &str,
    known_albums: &[String],
) -> ItunesDiscogResult {
    let term = format!("{artist} {title}");
    let mut best: Option<(i32, String, Option<u32>, Option<u32>)> = None;

    for country in ["JP", "US"] {
        let Ok(r) = c
            .get("https://itunes.apple.com/search")
            .query(&[
                ("term", term.as_str()),
                ("media", "music"),
                ("entity", "song"),
                ("limit", "10"),
                ("country", country),
            ])
            .send()
            .await
        else {
            continue;
        };

        if r.status() == reqwest::StatusCode::FORBIDDEN
            || r.status() == reqwest::StatusCode::TOO_MANY_REQUESTS
        {
            println!("[discog] iTunes {country} rate-limited ({})", r.status());
            return ItunesDiscogResult::RateLimited;
        }

        if !r.status().is_success() {
            continue;
        }

        let Ok(j) = r.json::<serde_json::Value>().await else {
            continue;
        };
        let Some(results) = j["results"].as_array() else {
            continue;
        };

        for x in results {
            let a_ok = artist.is_empty() || like(x["artistName"].as_str().unwrap_or(""), artist);
            let t_ok = like(x["trackName"].as_str().unwrap_or(""), title);
            if !a_ok || !t_ok {
                continue;
            }
            let col = x["collectionName"].as_str().unwrap_or("").trim();
            if col.is_empty() {
                continue;
            }
            let disc = x["discNumber"].as_u64().map(|n| n as u32);
            let track = x["trackNumber"].as_u64().map(|n| n as u32);

            let mut score = 0;
            if known_albums.iter().any(|k| like(k, col)) {
                score += 100;
            }
            if !like(col, title) {
                score += 30;
            }
            if track.is_some() {
                score += 10;
            }

            if best
                .as_ref()
                .map_or(true, |(b_score, _, _, _)| score > *b_score)
            {
                best = Some((score, col.to_string(), disc, track));
            }
        }

        if best.is_some() {
            break;
        }
    }

    match best {
        Some((_, album, disc, track)) => ItunesDiscogResult::Found { album, disc, track },
        None => ItunesDiscogResult::Miss,
    }
}

async fn musicbrainz_album_tracklist(
    c: &reqwest::Client,
    artist: &str,
    album: &str,
) -> HashMap<String, (u32, u32)> {
    let mut map = HashMap::new();
    if artist.trim().is_empty() || album.trim().is_empty() {
        return map;
    }

    let q = format!("artist:\"{artist}\" AND release:\"{album}\"");
    let Ok(r) = c
        .get("https://musicbrainz.org/ws/2/release/")
        .query(&[
            ("query", q.as_str()),
            ("inc", "recordings"),
            ("fmt", "json"),
            ("limit", "3"),
        ])
        .send()
        .await
    else {
        return map;
    };
    let Ok(j) = r.json::<serde_json::Value>().await else {
        return map;
    };
    let Some(releases) = j["releases"].as_array() else {
        return map;
    };

    for rel in releases {
        let Some(media) = rel["media"].as_array() else {
            continue;
        };
        for (idx, m) in media.iter().enumerate() {
            let disc = m["position"]
                .as_u64()
                .map(|n| n as u32)
                .unwrap_or((idx + 1) as u32);
            if let Some(tracks) = m["track"].as_array() {
                for t in tracks {
                    let t_title = t["title"].as_str().unwrap_or("");
                    let track_num = t["number"]
                        .as_str()
                        .and_then(|s| s.parse::<u32>().ok())
                        .or_else(|| t["position"].as_u64().map(|n| n as u32));
                    if let Some(num) = track_num {
                        let key = norm(t_title);
                        if !key.is_empty() {
                            map.entry(key).or_insert((disc, num));
                        }
                    }
                }
            }
        }
        if !map.is_empty() {
            break;
        }
    }

    map
}

pub async fn resolve_discography(
    artist: &str,
    title: &str,
    current_album: Option<&str>,
    known_albums: &[String],
) -> Option<(String, Option<u32>, Option<u32>)> {
    if artist.trim().is_empty() || title.trim().is_empty() {
        return None;
    }

    let c = mb_client()?;
    let q = format!("artist:\"{artist}\" AND recording:\"{title}\"");
    let r = c
        .get("https://musicbrainz.org/ws/2/recording/")
        .query(&[("query", q.as_str()), ("fmt", "json"), ("limit", "10")])
        .send()
        .await
        .ok()?;

    let j: serde_json::Value = r.json().await.ok()?;
    let recordings = j["recordings"].as_array()?;

    let mut best: Option<(i32, String, Option<u32>, Option<u32>)> = None;

    for rec in recordings {
        let rec_title = rec["title"].as_str().unwrap_or("");
        if !like(rec_title, title) {
            continue;
        }
        let Some(releases) = rec["releases"].as_array() else {
            continue;
        };

        for rel in releases {
            let rel_title = rel["title"].as_str().unwrap_or("").trim();
            if rel_title.is_empty() {
                continue;
            }
            let primary_type = rel["release-group"]["primary-type"]
                .as_str()
                .unwrap_or("");

            let mut disc: Option<u32> = None;
            let mut track: Option<u32> = None;
            if let Some(media) = rel["media"].as_array() {
                for (idx, m) in media.iter().enumerate() {
                    let m_pos = m["position"]
                        .as_u64()
                        .map(|n| n as u32)
                        .unwrap_or((idx + 1) as u32);
                    if let Some(tracks) = m["track"].as_array() {
                        if let Some(t) = tracks
                            .iter()
                            .find(|t| like(t["title"].as_str().unwrap_or(""), title))
                        {
                            disc = Some(m_pos);
                            track = t["number"]
                                .as_str()
                                .and_then(|s| s.parse::<u32>().ok())
                                .or_else(|| t["position"].as_u64().map(|n| n as u32));
                            break;
                        }
                    }
                }
            }

            let mut score = 0;
            if known_albums.iter().any(|k| like(k, rel_title)) {
                score += 100;
            }
            if let Some(cur) = current_album {
                if !cur.is_empty() && !like(cur, title) && like(cur, rel_title) {
                    score += 50;
                }
            }
            match primary_type {
                "Album" => score += 30,
                "EP" => score += 15,
                "Single" => score += 5,
                _ => {}
            }
            if track.is_some() {
                score += 10;
            }

            if best
                .as_ref()
                .map_or(true, |(b_score, _, _, _)| score > *b_score)
            {
                best = Some((score, rel_title.to_string(), disc, track));
            }
        }
    }

    best.map(|(_, album, disc, track)| (album, disc, track))
}

pub async fn resolve_library_discography<F>(tracks: &mut [TrackInfo], mut on_checkpoint: F)
where
    F: FnMut(&[TrackInfo]),
{
    let Some(c) = mb_client() else {
        return;
    };

    let total = tracks.len();
    let mut done = 0usize;
    let mut dirty = 0usize;

    // Fast path: mark tracks that already have both disc & track from local tags
    for t in tracks.iter_mut() {
        if t.discography_checked {
            done += 1;
            continue;
        }
        if t.disc.is_some() && t.track.is_some() {
            t.discography_checked = true;
            done += 1;
            dirty += 1;
        }
    }

    if dirty > 0 {
        on_checkpoint(tracks);
        println!("[discog] skipped {dirty} already-tagged tracks ({done} / {total})");
        dirty = 0;
    } else {
        println!("[discog] starting pass: {done} / {total} already checked");
    }

    let mut album_counts: HashMap<String, usize> = HashMap::new();
    for t in tracks.iter() {
        if let Some(a) = t.album.as_deref() {
            let a = a.trim();
            if !a.is_empty() {
                *album_counts.entry(a.to_string()).or_insert(0) += 1;
            }
        }
    }
    let known_albums: Vec<String> = album_counts
        .iter()
        .filter(|(_, cnt)| **cnt >= 2)
        .map(|(a, _)| a.clone())
        .collect();

    // Pass 1: Album-first MusicBrainz lookup
    let mut album_groups: HashMap<(String, String), Vec<usize>> = HashMap::new();
    for (idx, t) in tracks.iter().enumerate() {
        if t.discography_checked {
            continue;
        }
        if let (Some(artist), Some(album)) = (t.artist.as_deref(), t.album.as_deref()) {
            let count = album_counts.get(album).copied().unwrap_or(0);
            if count >= 2 && (t.disc.is_none() || t.track.is_none()) {
                album_groups
                    .entry((artist.to_string(), album.to_string()))
                    .or_default()
                    .push(idx);
            }
        }
    }

    let album_total = album_groups.len();
    if album_total > 0 {
        println!("[discog] Pass 1: checking {album_total} multi-track albums on MusicBrainz");
    }

    for (a_idx, ((artist, album), indices)) in album_groups.into_iter().enumerate() {
        println!(
            "[discog] [album {}/{}] {artist} - {album} ({} tracks)",
            a_idx + 1,
            album_total,
            indices.len()
        );
        let tracklist = musicbrainz_album_tracklist(&c, &artist, &album).await;
        if !tracklist.is_empty() {
            let mut matched = 0usize;
            for idx in indices {
                let title = tracks[idx]
                    .title
                    .as_deref()
                    .unwrap_or(&tracks[idx].file_name);
                let key = norm(title);
                if let Some(&(disc, track)) = tracklist.get(&key) {
                    tracks[idx].disc = Some(disc);
                    tracks[idx].track = Some(track);
                    tracks[idx].discography_checked = true;
                    done += 1;
                    dirty += 1;
                    matched += 1;
                }
            }
            if matched > 0 {
                println!("[discog]   -> matched {matched} tracks");
            }
            if dirty >= 25 {
                on_checkpoint(tracks);
                dirty = 0;
                println!("[discog] {done} / {total} (checkpoint saved)");
            }
        }
        tokio::time::sleep(Duration::from_millis(1100)).await;
    }

    if dirty > 0 {
        on_checkpoint(tracks);
        dirty = 0;
        println!("[discog] {done} / {total} (Pass 1 saved)");
    }

    // Pass 2: iTunes fast path (JP -> US), MusicBrainz fallback
    let mut itunes_throttled = false;

    for i in 0..total {
        if tracks[i].discography_checked {
            continue;
        }
        let artist = tracks[i].artist.as_deref().unwrap_or("").to_string();
        let title = tracks[i]
            .title
            .as_deref()
            .unwrap_or(&tracks[i].file_name)
            .to_string();
        let cur_album = tracks[i].album.clone();

        if artist.is_empty() || title.is_empty() {
            tracks[i].discography_checked = true;
            done += 1;
            dirty += 1;
            if dirty >= 25 {
                on_checkpoint(tracks);
                dirty = 0;
                println!("[discog] {done} / {total} (checkpoint saved)");
            }
            continue;
        }

        println!("[discog] [{done}/{total}] {artist} - {title}");

        let mut resolved = false;
        if !itunes_throttled {
            match itunes_discography(&c, &artist, &title, &known_albums).await {
                ItunesDiscogResult::Found { album, disc, track } => {
                    tracks[i].album = Some(album);
                    tracks[i].disc = disc.or(tracks[i].disc);
                    tracks[i].track = track.or(tracks[i].track);
                    resolved = true;
                    println!("[discog]   -> iTunes hit");
                }
                ItunesDiscogResult::RateLimited => {
                    itunes_throttled = true;
                    println!("[discog]   -> iTunes throttled, pausing until next batch");
                }
                ItunesDiscogResult::Miss => {}
            }
        }

        if !resolved {
            if let Some((album, disc, track)) =
                resolve_discography(&artist, &title, cur_album.as_deref(), &known_albums).await
            {
                tracks[i].album = Some(album);
                tracks[i].disc = disc.or(tracks[i].disc);
                tracks[i].track = track.or(tracks[i].track);
                println!("[discog]   -> MusicBrainz hit");
            } else {
                println!("[discog]   -> miss");
            }
            tokio::time::sleep(Duration::from_millis(1100)).await;
        } else {
            tokio::time::sleep(Duration::from_millis(3000)).await;
        }

        tracks[i].discography_checked = true;
        done += 1;
        dirty += 1;

        if dirty >= 25 {
            on_checkpoint(tracks);
            dirty = 0;
            itunes_throttled = false;
            println!("[discog] {done} / {total} (checkpoint saved)");
        }
    }

    if dirty > 0 {
        on_checkpoint(tracks);
    }

    println!("[discog] finished! {done} / {total}");
}

#[cfg(test)]
mod artwork_crop_tests {
    use super::safe_center_square_crop;
    use image::{Rgb, RgbImage};

    #[test]
    fn crops_when_both_side_bands_are_flat() {
        let mut img = RgbImage::from_pixel(640, 360, Rgb([28, 55, 58]));
        for y in 0..360 {
            for x in 140..500 {
                let v = ((x * 3 + y * 5) % 220) as u8;
                img.put_pixel(x, y, Rgb([v, 255 - v, v / 2]));
            }
        }
        assert!(safe_center_square_crop(&img));
    }

    #[test]
    fn does_not_crop_when_either_side_contains_detail() {
        let mut img = RgbImage::from_pixel(640, 360, Rgb([28, 55, 58]));
        for y in 0..360 {
            for x in 0..95 {
                let v = ((x * 7 + y * 11) % 255) as u8;
                img.put_pixel(x, y, Rgb([v, 255 - v, v / 2]));
            }
        }
        assert!(!safe_center_square_crop(&img));
    }

    #[test]
    fn does_not_crop_square_art() {
        let img = RgbImage::from_pixel(500, 500, Rgb([28, 55, 58]));
        assert!(!safe_center_square_crop(&img));
    }
}
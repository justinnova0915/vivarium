use image::{imageops, DynamicImage, ImageFormat, RgbImage};
use lofty::{
    file::{AudioFile, TaggedFileExt},
    picture::PictureType,
    probe::Probe,
    tag::Accessor,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{fs, path::Path, time::Duration};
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
    /// Album exactly as tagged in the file; `album` may be replaced by the resolver.
    #[serde(default)]
    pub tag_album: Option<String>,
    #[serde(default)]
    pub release_group: Option<String>,
    #[serde(default)]
    pub resolver_version: u32,
    #[serde(default)]
    pub album_locked: bool,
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
        tag_album: None,
        release_group: None,
        resolver_version: 0,
        album_locked: false,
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
            t.tag_album = t.album.clone();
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
        // two different "Greatest Hits" must not interleave
        .then_with(|| a.release_group.cmp(&b.release_group))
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
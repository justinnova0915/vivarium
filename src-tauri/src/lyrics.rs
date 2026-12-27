use lofty::{file::TaggedFileExt, probe::Probe, tag::ItemKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const NEGATIVE_CACHE_SECS: u64 = 10 * 60;
const MAX_DURATION_DIFF_SECS: f64 = 4.0;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct LyricLine {
    pub time_ms: u64,
    pub text: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct LyricsResult {
    pub synced: bool,
    pub lines: Vec<LyricLine>,
    pub source: String,
}

#[derive(Serialize, Deserialize)]
struct CacheEntry {
    saved_at: u64,
    result: Option<LyricsResult>,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn hex(data: &[u8]) -> String {
    Sha256::digest(data)
        .iter()
        .take(8)
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn norm(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

fn exact_match(
    query_artist: &str,
    query_title: &str,
    found_artists: &[&str],
    found_title: &str,
) -> bool {
    let qa = norm(query_artist);
    let qt = norm(query_title);
    if qa.is_empty() || qt.is_empty() {
        return false;
    }
    if norm(found_title) != qt {
        return false;
    }
    found_artists.iter().any(|a| norm(a) == qa)
}

fn cache_path(cache_dir: &Path, artist: &str, title: &str, duration: f64) -> std::path::PathBuf {
    let key = format!("{}|{}|{}", norm(artist), norm(title), duration.round() as u64);
    cache_dir.join(format!("{}.json", hex(key.as_bytes())))
}

/// Parses standard LRC `[mm:ss.xx]` / `[mm:ss.xxx]` timestamps (including multi-tag lines).
pub fn parse_lrc(raw: &str) -> Vec<LyricLine> {
    let mut lines = Vec::new();
    for raw_line in raw.lines() {
        let mut rest = raw_line.trim();
        let mut times = Vec::new();

        while rest.starts_with('[') {
            let Some(end) = rest.find(']') else { break };
            let tag = &rest[1..end];
            if let Some(ms) = parse_timestamp(tag) {
                times.push(ms);
                rest = rest[end + 1..].trim_start();
            } else {
                // Skip metadata tags like [ar:...], [ti:...], [offset:...]
                break;
            }
        }

        if times.is_empty() {
            continue;
        }
        let text = rest.trim().to_string();
        for time_ms in times {
            lines.push(LyricLine {
                time_ms,
                text: text.clone(),
            });
        }
    }

    lines.sort_by_key(|l| l.time_ms);
    lines
}

fn parse_timestamp(tag: &str) -> Option<u64> {
    let (mins_str, sec_part) = tag.split_once(':')?;
    let mins: u64 = mins_str.trim().parse().ok()?;
    let (secs_str, frac_str) = match sec_part.split_once('.') {
        Some((s, f)) => (s, f),
        None => match sec_part.split_once(':') {
            Some((s, f)) => (s, f),
            None => (sec_part, "0"),
        },
    };
    let secs: u64 = secs_str.trim().parse().ok()?;
    let frac_digits = frac_str.trim();
    let frac_ms = match frac_digits.len() {
        0 => 0,
        1 => frac_digits.parse::<u64>().ok()? * 100,
        2 => frac_digits.parse::<u64>().ok()? * 10,
        _ => frac_digits[..3].parse::<u64>().ok()?,
    };
    Some((mins * 60 + secs) * 1000 + frac_ms)
}

fn read_sidecar_lrc(audio_path: &Path) -> Option<LyricsResult> {
    let lrc_path = audio_path.with_extension("lrc");
    let raw = fs::read_to_string(lrc_path).ok()?;
    let lines = parse_lrc(&raw);
    if lines.is_empty() {
        return None;
    }
    Some(LyricsResult {
        synced: true,
        lines,
        source: "sidecar".into(),
    })
}

fn read_embedded_lrc(audio_path: &Path) -> Option<LyricsResult> {
    let tf = Probe::open(audio_path).ok()?.read().ok()?;
    let tag = tf.primary_tag().or_else(|| tf.first_tag())?;
    for key in [ItemKey::Lyrics, ItemKey::Unknown("SYNCEDLYRICS".into())] {
        if let Some(val) = tag.get_string(&key) {
            let lines = parse_lrc(val);
            if !lines.is_empty() {
                return Some(LyricsResult {
                    synced: true,
                    lines,
                    source: "embedded".into(),
                });
            }
        }
    }
    None
}

async fn fetch_lrclib(
    c: &reqwest::Client,
    artist: &str,
    title: &str,
    album: &str,
    duration: f64,
) -> Option<LyricsResult> {
    let dur_i = duration.round() as i64;
    let exact = c
        .get("https://lrclib.net/api/get")
        .query(&[
            ("artist_name", artist),
            ("track_name", title),
            ("album_name", album),
            ("duration", &dur_i.to_string()),
        ])
        .send()
        .await;

    if let Ok(resp) = exact {
        if resp.status().is_success() {
            if let Ok(j) = resp.json::<serde_json::Value>().await {
                let fa = j["artistName"].as_str().unwrap_or("");
                let ft = j["trackName"].as_str().unwrap_or("");
                if exact_match(artist, title, &[fa], ft) {
                    if let Some(s) = j["syncedLyrics"].as_str() {
                        let lines = parse_lrc(s);
                        if !lines.is_empty() {
                            return Some(LyricsResult {
                                synced: true,
                                lines,
                                source: "lrclib".into(),
                            });
                        }
                    }
                }
            }
        }
    }

    let q = format!("{artist} {title}").trim().to_string();
    let resp = c
        .get("https://lrclib.net/api/search")
        .query(&[("q", q.as_str())])
        .send()
        .await
        .ok()?;
    let arr = resp.json::<serde_json::Value>().await.ok()?;
    let items = arr.as_array()?;
    let best = items
        .iter()
        .filter_map(|x| {
            let fa = x["artistName"].as_str().unwrap_or("");
            let ft = x["trackName"].as_str().unwrap_or("");
            if !exact_match(artist, title, &[fa], ft) {
                return None;
            }
            let s = x["syncedLyrics"].as_str()?;
            let lines = parse_lrc(s);
            if lines.is_empty() {
                return None;
            }
            let d = x["duration"].as_f64().unwrap_or(0.0);
            let diff = if duration > 0.0 {
                (d - duration).abs()
            } else {
                0.0
            };
            if duration > 0.0 && diff > MAX_DURATION_DIFF_SECS {
                return None;
            }
            Some((diff, lines))
        })
        .min_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal))?;

    Some(LyricsResult {
        synced: true,
        lines: best.1,
        source: "lrclib".into(),
    })
}

async fn fetch_netease(
    c: &reqwest::Client,
    artist: &str,
    title: &str,
    duration: f64,
) -> Option<LyricsResult> {
    let q = format!("{artist} {title}").trim().to_string();
    let search = c
        .get("https://music.163.com/api/search/get")
        .header("Referer", "https://music.163.com/")
        .query(&[("s", q.as_str()), ("type", "1"), ("limit", "5")])
        .send()
        .await
        .ok()?
        .json::<serde_json::Value>()
        .await
        .ok()?;

    let songs = search["result"]["songs"].as_array()?;
    let target_ms = duration * 1000.0;
    let song_id = songs
        .iter()
        .filter_map(|s| {
            let id = s["id"].as_u64()?;
            let ft = s["name"].as_str().unwrap_or("");
            let found_artists: Vec<&str> = s["artists"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|a| a["name"].as_str())
                        .collect()
                })
                .unwrap_or_default();
            if !exact_match(artist, title, &found_artists, ft) {
                return None;
            }
            let dur = s["duration"].as_f64().unwrap_or(0.0);
            let diff = if duration > 0.0 {
                (dur - target_ms).abs() / 1000.0
            } else {
                0.0
            };
            if duration > 0.0 && diff > MAX_DURATION_DIFF_SECS {
                return None;
            }
            Some((diff, id))
        })
        .min_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal))
        .map(|(_, id)| id)?;

    let lyric_json = c
        .get("https://music.163.com/api/song/lyric")
        .header("Referer", "https://music.163.com/")
        .query(&[("id", song_id.to_string().as_str()), ("lv", "1"), ("tv", "-1")])
        .send()
        .await
        .ok()?
        .json::<serde_json::Value>()
        .await
        .ok()?;

    let raw = lyric_json["lrc"]["lyric"].as_str()?;
    let lines = parse_lrc(raw);
    if lines.is_empty() {
        return None;
    }
    Some(LyricsResult {
        synced: true,
        lines,
        source: "netease".into(),
    })
}

pub async fn get_lyrics(
    audio_path: &Path,
    artist: &str,
    title: &str,
    album: &str,
    duration: f64,
    cache_dir: &Path,
    force_refresh: bool,
) -> LyricsResult {
    let cp = cache_path(cache_dir, artist, title, duration);

    if !force_refresh {
        if let Ok(raw) = fs::read_to_string(&cp) {
            if let Ok(entry) = serde_json::from_str::<CacheEntry>(&raw) {
                match entry.result {
                    Some(res) => return res,
                    None if now_secs().saturating_sub(entry.saved_at) < NEGATIVE_CACHE_SECS => {
                        return LyricsResult {
                            synced: false,
                            lines: vec![],
                            source: "none".into(),
                        };
                    }
                    _ => {}
                }
            }
        }
        if let Some(res) = read_sidecar_lrc(audio_path) {
            return res;
        }
        if let Some(res) = read_embedded_lrc(audio_path) {
            return res;
        }
    }

    let client = match reqwest::Client::builder()
        .user_agent("vivarium/0.1 (personal music player)")
        .timeout(Duration::from_secs(8))
        .build()
    {
        Ok(c) => c,
        Err(_) => {
            return LyricsResult {
                synced: false,
                lines: vec![],
                source: "none".into(),
            }
        }
    };

    let c1 = client.clone();
    let (a1, t1) = (artist.to_string(), title.to_string());
    let netease_task = tauri::async_runtime::spawn(async move {
        fetch_netease(&c1, &a1, &t1, duration).await
    });

    let c2 = client;
    let (a2, t2, al2) = (artist.to_string(), title.to_string(), album.to_string());
    let lrclib_task = tauri::async_runtime::spawn(async move {
        fetch_lrclib(&c2, &a2, &t2, &al2, duration).await
    });

    let netease = netease_task.await.ok().flatten();
    let lrclib = lrclib_task.await.ok().flatten();

    let found = lrclib.or(netease);
    let entry = CacheEntry {
        saved_at: now_secs(),
        result: found.clone(),
    };
    if let Ok(json) = serde_json::to_string(&entry) {
        let _ = fs::write(&cp, json);
    }

    found.unwrap_or(LyricsResult {
        synced: false,
        lines: vec![],
        source: "none".into(),
    })
}
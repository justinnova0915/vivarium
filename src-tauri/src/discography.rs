use crate::core::TrackInfo;
use bzip2::read::BzDecoder;
use rusqlite::{params, Connection};
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::time::Instant;
use tar::Archive;

pub const RESOLVER_VERSION: u32 = 13;
const DEFAULT_DB_PATH: &str = "musicbrainz_vivarium.db";
const DURATION_HARD_TOLERANCE_MS: u64 = 15_000;

#[derive(Debug, Clone)]
pub struct ResolvedMatch {
    pub collection_name: String,
    pub release_group_mbid: String,
    pub track_number: Option<u32>,
    pub disc_number: Option<u32>,
    pub tier: u8, // 0 = Album, 1 = EP, 2 = Single, 3 = Compilation / Live / Remix / Soundtrack
    pub exact_edition: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum VersionKind {
    Instrumental,
    Remix,
    Acoustic,
    Live,
    Demo,
    Cover,
    TvOrShort,
    Reloaded,
}

fn normalize_brackets(s: &str) -> String {
    s.replace(['（', '「', '『', '【', '［', '＜'], "(")
        .replace(['）', '」', '』', '】', '］', '＞'], ")")
}

fn normalize_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn expand_roman_numerals(s: &str) -> String {
    s.replace('Ⅰ', "I")
        .replace('Ⅱ', "II")
        .replace('Ⅲ', "III")
        .replace('Ⅳ', "IV")
        .replace('Ⅴ', "V")
        .replace('Ⅵ', "VI")
        .replace('Ⅶ', "VII")
        .replace('Ⅷ', "VIII")
        .replace('Ⅸ', "IX")
        .replace('Ⅹ', "X")
        .replace('Ⅺ', "XI")
        .replace('Ⅻ', "XII")
}

fn normalize_alnum_lower(s: &str) -> String {
    expand_roman_numerals(s)
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

fn word_tokens(s: &str) -> Vec<String> {
    normalize_brackets(s)
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(|t| t.to_lowercase())
        .collect()
}

fn strip_featuring_and_brackets(title: &str) -> String {
    let normalized = title
        .replace(['（', '【', '［', '＜'], "(")
        .replace(['）', '】', '］', '＞'], ")");
    let mut out = String::with_capacity(normalized.len());
    let mut chars = normalized.char_indices().peekable();

    while let Some((idx, ch)) = chars.next() {
        if ch == '(' {
            let rest = &normalized[idx + ch.len_utf8()..];
            if let Some(end_rel) = rest.find(')') {
                let skip_to = idx + ch.len_utf8() + end_rel + 1;
                while let Some(&(next_i, _)) = chars.peek() {
                    if next_i < skip_to {
                        chars.next();
                    } else {
                        break;
                    }
                }
                continue;
            }
        }
        out.push(ch);
    }

    let lower = out.to_lowercase();
    for marker in [" - feat.", " - ft.", " feat.", " ft."] {
        if let Some(pos) = lower.find(marker) {
            out.truncate(pos);
            break;
        }
    }
    normalize_ws(&out)
}

fn split_artists_preserving_groups(raw: &str) -> Vec<String> {
    let s = normalize_brackets(raw);
    let mut parts = Vec::new();
    let mut current = String::new();
    let lower = s.to_lowercase();
    let bytes = s.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        let matched_sep = [
            " feat. ", " ft. ", " feat ", " ft ", " & ", " / ", " x ", "×", "・",
        ]
        .iter()
        .find(|sep| lower[i..].starts_with(**sep));

        if let Some(sep) = matched_sep {
            let trimmed = current.trim();
            if !trimmed.is_empty() {
                parts.push(trimmed.to_string());
            }
            current.clear();
            i += sep.len();
            continue;
        }

        let ch = s[i..].chars().next().unwrap();
        if ch == ',' {
            let after = lower[i + ch.len_utf8()..].trim_start();
            if !after.starts_with("the ")
                && !after.starts_with("inc")
                && !after.starts_with("jr")
            {
                let trimmed = current.trim();
                if !trimmed.is_empty() {
                    parts.push(trimmed.to_string());
                }
                current.clear();
                i += ch.len_utf8();
                continue;
            }
        }

        current.push(ch);
        i += ch.len_utf8();
    }

    let trimmed = current.trim();
    if !trimmed.is_empty() {
        parts.push(trimmed.to_string());
    }
    parts
}

fn detect_version_kinds(title: &str) -> HashSet<VersionKind> {
    let tokens = word_tokens(title);
    let mut kinds = HashSet::new();

    let has_phrase = |phrase: &[&str]| {
        tokens
            .windows(phrase.len())
            .any(|w| w.iter().enumerate().all(|(i, t)| t == phrase[i]))
    };

    if tokens
        .iter()
        .any(|t| matches!(t.as_str(), "instrumental" | "inst" | "karaoke" | "offvocal"))
        || has_phrase(&["off", "vocal"])
        || has_phrase(&["off", "voice"])
    {
        kinds.insert(VersionKind::Instrumental);
    }
    if tokens
        .iter()
        .any(|t| matches!(t.as_str(), "remix" | "rmx" | "edit" | "bootleg"))
    {
        kinds.insert(VersionKind::Remix);
    }
    if tokens
        .iter()
        .any(|t| matches!(t.as_str(), "acoustic" | "unplugged"))
    {
        kinds.insert(VersionKind::Acoustic);
    }
    if tokens.iter().any(|t| matches!(t.as_str(), "live" | "concert")) {
        kinds.insert(VersionKind::Live);
    }
    if tokens.iter().any(|t| matches!(t.as_str(), "demo" | "rough")) {
        kinds.insert(VersionKind::Demo);
    }
    if tokens.iter().any(|t| matches!(t.as_str(), "cover")) {
        kinds.insert(VersionKind::Cover);
    }
    if tokens.iter().any(|t| matches!(t.as_str(), "reloaded")) {
        kinds.insert(VersionKind::Reloaded);
    }
    if has_phrase(&["tv", "size"])
        || has_phrase(&["short", "ver"])
        || has_phrase(&["short", "version"])
    {
        kinds.insert(VersionKind::TvOrShort);
    }

    kinds
}

fn extract_years(title: &str) -> HashSet<String> {
    word_tokens(title)
        .into_iter()
        .filter(|t| t.len() == 4 && t.chars().all(|c| c.is_ascii_digit()))
        .collect()
}

fn version_compatible(local_title: &str, remote_title: &str) -> bool {
    if detect_version_kinds(local_title) != detect_version_kinds(remote_title) {
        return false;
    }
    let ly = extract_years(local_title);
    let ry = extract_years(remote_title);
    if ly != ry {
        return false;
    }
    true
}

fn title_matches(local_title: &str, remote_title: &str) -> bool {
    let na = normalize_alnum_lower(&strip_featuring_and_brackets(local_title));
    let nb = normalize_alnum_lower(&strip_featuring_and_brackets(remote_title));
    if na.is_empty() || nb.is_empty() {
        return false;
    }
    if na == nb {
        return true;
    }
    let (shorter, longer) = if na.len() <= nb.len() {
        (&na, &nb)
    } else {
        (&nb, &na)
    };
    shorter.chars().count() >= 4 && longer.starts_with(shorter)
}

fn mb_unescape(s: &str) -> String {
    if s == "\\N" {
        return String::new();
    }
    s.replace("\\\\", "\\")
        .replace("\\t", "\t")
        .replace("\\n", "\n")
        .replace("\\r", "\r")
}

fn build_pruned_sqlite(dump_path: &str, db_path: &str, tracks: &[TrackInfo]) -> rusqlite::Result<()> {
    let build_start = Instant::now();
    let mut target_artists: HashSet<String> = HashSet::new();
    let mut raw_artist_count = 0usize;
    let mut tracks_missing_artist = 0usize;

    for t in tracks {
        match t.artist.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => {
                raw_artist_count += 1;
                for part in split_artists_preserving_groups(raw) {
                    let norm = normalize_alnum_lower(&part);
                    if !norm.is_empty() {
                        target_artists.insert(norm);
                    }
                }
            }
            None => tracks_missing_artist += 1,
        }
    }

    println!(
        "[discog:build:step1] dump_path={dump_path} db_path={db_path} tracks_with_artist={raw_artist_count} tracks_missing_artist={tracks_missing_artist} unique_norm_artist_keys={}",
        target_artists.len()
    );
    let mut sample_keys: Vec<_> = target_artists.iter().take(15).cloned().collect();
    sample_keys.sort();
    println!("[discog:build:step1] sample target keys: {:?}", sample_keys);

    let step1_start = Instant::now();
    let mut matched_artist_ids: HashSet<i64> = HashSet::new();
    let mut artist_names: Vec<(String, i64)> = Vec::new();
    let mut artist_table_hits = 0usize;
    let mut alias_table_hits = 0usize;
    let mut artist_lines = 0u64;
    let mut alias_lines = 0u64;
    let mut seen_artist_entry = false;
    let mut seen_alias_entry = false;
    let mut matched_target_keys: HashSet<String> = HashSet::new();

    {
        let file = File::open(dump_path).expect("Failed to open mbdump.tar.bz2");
        let mut archive = Archive::new(BzDecoder::new(BufReader::new(file)));
        for (entry_idx, entry_res) in archive.entries().expect("Invalid tar archive").enumerate() {
            let entry = entry_res.expect("Failed reading tar entry");
            let path = entry.path().unwrap().to_string_lossy().into_owned();
            if path.ends_with("mbdump/artist") {
                seen_artist_entry = true;
                println!(
                    "[discog:build:step1] found mbdump/artist at tar_entry={entry_idx} path={path} (+{:.1}s)",
                    step1_start.elapsed().as_secs_f64()
                );
                for line in BufReader::new(entry).lines().map_while(Result::ok) {
                    artist_lines += 1;
                    if artist_lines % 500_000 == 0 {
                        println!(
                            "[discog:build:step1] mbdump/artist lines={artist_lines} matched_ids={} hits={artist_table_hits} (+{:.1}s)",
                            matched_artist_ids.len(),
                            step1_start.elapsed().as_secs_f64()
                        );
                    }
                    let cols: Vec<&str> = line.split('\t').collect();
                    if cols.len() > 3 {
                        if let Ok(id) = cols[0].parse::<i64>() {
                            let raw_n1 = mb_unescape(cols[2]);
                            let raw_n2 = mb_unescape(cols[3]);
                            let n1 = normalize_alnum_lower(&raw_n1);
                            let n2 = normalize_alnum_lower(&raw_n2);
                            let hit1 = target_artists.contains(&n1);
                            let hit2 = target_artists.contains(&n2);
                            if hit1 || hit2 {
                                matched_artist_ids.insert(id);
                                artist_table_hits += 1;
                                if hit1 {
                                    matched_target_keys.insert(n1.clone());
                                }
                                if hit2 {
                                    matched_target_keys.insert(n2.clone());
                                }
                                if artist_table_hits <= 20 {
                                    println!(
                                        "[discog:build:step1:artist_hit] id={id} name='{}' sort='{}' norm=({}, {})",
                                        raw_n1, raw_n2, n1, n2
                                    );
                                }
                                if !n1.is_empty() {
                                    artist_names.push((n1, id));
                                }
                                if !n2.is_empty() {
                                    artist_names.push((n2, id));
                                }
                            }
                        }
                    }
                }
                println!(
                    "[discog:build:step1] finished mbdump/artist: lines={artist_lines} hits={artist_table_hits} total_ids={} (+{:.1}s)",
                    matched_artist_ids.len(),
                    step1_start.elapsed().as_secs_f64()
                );
            } else if path.ends_with("mbdump/artist_alias") {
                seen_alias_entry = true;
                println!(
                    "[discog:build:step1] found mbdump/artist_alias at tar_entry={entry_idx} path={path} (+{:.1}s)",
                    step1_start.elapsed().as_secs_f64()
                );
                for line in BufReader::new(entry).lines().map_while(Result::ok) {
                    alias_lines += 1;
                    if alias_lines % 500_000 == 0 {
                        println!(
                            "[discog:build:step1] mbdump/artist_alias lines={alias_lines} matched_ids={} alias_hits={alias_table_hits} (+{:.1}s)",
                            matched_artist_ids.len(),
                            step1_start.elapsed().as_secs_f64()
                        );
                    }
                    let cols: Vec<&str> = line.split('\t').collect();
                    if cols.len() > 2 {
                        if let Ok(artist_id) = cols[1].parse::<i64>() {
                            let raw_alias = mb_unescape(cols[2]);
                            let norm = normalize_alnum_lower(&raw_alias);
                            let hit = target_artists.contains(&norm);
                            if hit {
                                matched_artist_ids.insert(artist_id);
                                matched_target_keys.insert(norm.clone());
                                alias_table_hits += 1;
                                if alias_table_hits <= 20 {
                                    println!(
                                        "[discog:build:step1:alias_hit] artist_id={artist_id} alias='{}' norm='{norm}'",
                                        raw_alias
                                    );
                                }
                            }
                            if matched_artist_ids.contains(&artist_id) && !norm.is_empty() {
                                artist_names.push((norm, artist_id));
                            }
                        }
                    }
                }
                println!(
                    "[discog:build:step1] finished mbdump/artist_alias: lines={alias_lines} alias_hits={alias_table_hits} total_ids={} (+{:.1}s)",
                    matched_artist_ids.len(),
                    step1_start.elapsed().as_secs_f64()
                );
            }
        }
    }

    let missing_keys: Vec<_> = target_artists
        .difference(&matched_target_keys)
        .take(25)
        .cloned()
        .collect();
    println!(
        "[discog:build:step1] summary: seen_artist={seen_artist_entry} seen_alias={seen_alias_entry} matched_keys={}/{} unmatched_sample={:?} total_ids={} lookup_rows={} ({:.1}s)",
        matched_target_keys.len(),
        target_artists.len(),
        missing_keys,
        matched_artist_ids.len(),
        artist_names.len(),
        step1_start.elapsed().as_secs_f64()
    );

    println!(
        "[discog:build:step2] Matched {} artist IDs. Pass 2/5: collecting credits...",
        matched_artist_ids.len()
    );
    let step2_start = Instant::now();
    let mut matched_credits: HashMap<i64, Vec<i64>> = HashMap::new();
    let mut credit_artist_count: HashMap<i64, usize> = HashMap::new();
    let mut credit_lines = 0u64;

    {
        let file = File::open(dump_path).unwrap();
        let mut archive = Archive::new(BzDecoder::new(BufReader::new(file)));
        for entry in archive.entries().unwrap() {
            let entry = entry.unwrap();
            let path = entry.path().unwrap().to_string_lossy().into_owned();
            if path.ends_with("mbdump/artist_credit_name") {
                for line in BufReader::new(entry).lines().map_while(Result::ok) {
                    credit_lines += 1;
                    if credit_lines % 2_000_000 == 0 {
                        println!(
                            "[discog:build:step2] lines={credit_lines} matched_credits={} (+{:.1}s)",
                            matched_credits.len(),
                            step2_start.elapsed().as_secs_f64()
                        );
                    }
                    let cols: Vec<&str> = line.split('\t').collect();
                    if cols.len() > 2 {
                        if let (Ok(credit_id), Ok(artist_id)) =
                            (cols[0].parse::<i64>(), cols[2].parse::<i64>())
                        {
                            *credit_artist_count.entry(credit_id).or_insert(0) += 1;
                            if matched_artist_ids.contains(&artist_id) {
                                matched_credits.entry(credit_id).or_default().push(artist_id);
                            }
                        }
                    }
                }
            }
        }
    }
    println!(
        "[discog:build:step2] done: lines={credit_lines} matched_credits={} ({:.1}s)",
        matched_credits.len(),
        step2_start.elapsed().as_secs_f64()
    );

    println!("[discog:build:step3] Pass 3/5: collecting release groups, releases & dates...");
    let step3_start = Instant::now();
    let mut release_groups: HashMap<i64, (String, String, Option<i32>)> = HashMap::new();
    let mut rg_secondary_types: HashMap<i64, Vec<i32>> = HashMap::new();
    let mut releases: HashMap<i64, (String, String, i64, Option<i32>)> = HashMap::new();
    let mut release_dates: HashMap<i64, String> = HashMap::new();

    {
        let file = File::open(dump_path).unwrap();
        let mut archive = Archive::new(BzDecoder::new(BufReader::new(file)));
        for entry in archive.entries().unwrap() {
            let entry = entry.unwrap();
            let path = entry.path().unwrap().to_string_lossy().into_owned();
            if path.ends_with("mbdump/release_group") {
                for line in BufReader::new(entry).lines().map_while(Result::ok) {
                    let cols: Vec<&str> = line.split('\t').collect();
                    if cols.len() > 4 {
                        if let (Ok(id), Ok(ac)) = (cols[0].parse::<i64>(), cols[3].parse::<i64>()) {
                            if matched_credits.contains_key(&ac) {
                                release_groups.insert(
                                    id,
                                    (
                                        mb_unescape(cols[1]),
                                        mb_unescape(cols[2]),
                                        cols[4].parse::<i32>().ok(),
                                    ),
                                );
                            }
                        }
                    }
                }
            } else if path.ends_with("mbdump/release_group_secondary_type_join") {
                for line in BufReader::new(entry).lines().map_while(Result::ok) {
                    let cols: Vec<&str> = line.split('\t').collect();
                    if cols.len() >= 2 {
                        if let (Ok(rg_id), Ok(sec_type)) =
                            (cols[0].parse::<i64>(), cols[1].parse::<i32>())
                        {
                            rg_secondary_types.entry(rg_id).or_default().push(sec_type);
                        }
                    }
                }
            } else if path.ends_with("mbdump/release") {
                for line in BufReader::new(entry).lines().map_while(Result::ok) {
                    let cols: Vec<&str> = line.split('\t').collect();
                    if cols.len() > 5 {
                        if let (Ok(id), Ok(ac), Ok(rg_id)) = (
                            cols[0].parse::<i64>(),
                            cols[3].parse::<i64>(),
                            cols[4].parse::<i64>(),
                        ) {
                            if matched_credits.contains_key(&ac)
                                || release_groups.contains_key(&rg_id)
                            {
                                releases.insert(
                                    id,
                                    (
                                        mb_unescape(cols[1]),
                                        mb_unescape(cols[2]),
                                        rg_id,
                                        cols[5].parse::<i32>().ok(),
                                    ),
                                );
                            }
                        }
                    }
                }
            } else if path.ends_with("mbdump/release_country")
                || path.ends_with("mbdump/release_unknown_country")
            {
                for line in BufReader::new(entry).lines().map_while(Result::ok) {
                    let cols: Vec<&str> = line.split('\t').collect();
                    let offset = if path.ends_with("release_country") { 2 } else { 1 };
                    if cols.len() >= offset + 3 {
                        if let Ok(rel_id) = cols[0].parse::<i64>() {
                            let y = cols[offset].parse::<u32>().unwrap_or(9999);
                            let m = cols[offset + 1].parse::<u32>().unwrap_or(99);
                            let d = cols[offset + 2].parse::<u32>().unwrap_or(99);
                            let date_str = format!("{y:04}-{m:02}-{d:02}");
                            release_dates
                                .entry(rel_id)
                                .and_modify(|e| {
                                    if date_str < *e {
                                        *e = date_str.clone();
                                    }
                                })
                                .or_insert(date_str);
                        }
                    }
                }
            }
        }
    }
    println!(
        "[discog:build:step3] done: release_groups={} releases={} dates={} ({:.1}s)",
        release_groups.len(),
        releases.len(),
        release_dates.len(),
        step3_start.elapsed().as_secs_f64()
    );

    println!(
        "[discog:build:step4] Pass 4/5: scanning media for {} releases...",
        releases.len()
    );
    let step4_start = Instant::now();
    let mut media: HashMap<i64, (i64, u32)> = HashMap::new();

    {
        let file = File::open(dump_path).unwrap();
        let mut archive = Archive::new(BzDecoder::new(BufReader::new(file)));
        for entry in archive.entries().unwrap() {
            let entry = entry.unwrap();
            let path = entry.path().unwrap().to_string_lossy().into_owned();
            if path.ends_with("mbdump/medium") {
                for line in BufReader::new(entry).lines().map_while(Result::ok) {
                    let cols: Vec<&str> = line.split('\t').collect();
                    if cols.len() >= 3 {
                        if let (Ok(mid), Ok(rel_id), Ok(pos)) = (
                            cols[0].parse::<i64>(),
                            cols[1].parse::<i64>(),
                            cols[2].parse::<u32>(),
                        ) {
                            if releases.contains_key(&rel_id) {
                                media.insert(mid, (rel_id, pos));
                            }
                        }
                    }
                }
            }
        }
    }
    println!(
        "[discog:build:step4] done: media={} ({:.1}s)",
        media.len(),
        step4_start.elapsed().as_secs_f64()
    );

    println!("[discog:build:step5] Pass 5/5: scanning tracks & writing SQLite...");
    let step5_start = Instant::now();
    let mut medium_track_counts: HashMap<i64, u32> = HashMap::new();
    let mut track_rows: Vec<(String, String, i64, i64, u32, u32, i64, Option<i64>)> = Vec::new();
    let mut track_lines = 0u64;

    {
        let file = File::open(dump_path).unwrap();
        let mut archive = Archive::new(BzDecoder::new(BufReader::new(file)));
        for entry in archive.entries().unwrap() {
            let entry = entry.unwrap();
            let path = entry.path().unwrap().to_string_lossy().into_owned();
            if path.ends_with("mbdump/track") {
                for line in BufReader::new(entry).lines().map_while(Result::ok) {
                    track_lines += 1;
                    if track_lines % 3_000_000 == 0 {
                        println!(
                            "[discog:build:step5] track_lines={track_lines} kept_tracks={} (+{:.1}s)",
                            track_rows.len(),
                            step5_start.elapsed().as_secs_f64()
                        );
                    }
                    let cols: Vec<&str> = line.split('\t').collect();
                    if cols.len() >= 9 {
                        if let (Ok(mid), Ok(pos), Ok(ac)) = (
                            cols[3].parse::<i64>(),
                            cols[4].parse::<u32>(),
                            cols[7].parse::<i64>(),
                        ) {
                            if let Some(&(rel_id, disc_pos)) = media.get(&mid) {
                                *medium_track_counts.entry(mid).or_insert(0) += 1;
                                let raw_title = mb_unescape(cols[6]);
                                let norm_title = normalize_alnum_lower(
                                    &strip_featuring_and_brackets(&raw_title),
                                );
                                let length_ms = cols[8].parse::<i64>().ok();
                                track_rows.push((
                                    norm_title, raw_title, ac, rel_id, disc_pos, pos, mid,
                                    length_ms,
                                ));
                            }
                        }
                    }
                }
            }
        }
    }
    println!(
        "[discog:build:step5] scanned track_lines={track_lines} kept_tracks={} (+{:.1}s)",
        track_rows.len(),
        step5_start.elapsed().as_secs_f64()
    );

    if Path::new(db_path).exists() {
        let _ = std::fs::remove_file(db_path);
    }
    let mut conn = Connection::open(db_path)?;
    conn.execute_batch(
        "PRAGMA journal_mode = OFF;
         PRAGMA synchronous = OFF;
         CREATE TABLE artist_lookup (norm_name TEXT NOT NULL, artist_id INTEGER NOT NULL);
         CREATE TABLE credit_artist (credit_id INTEGER NOT NULL, artist_id INTEGER NOT NULL, total_artists INTEGER NOT NULL);
         CREATE TABLE release_group (id INTEGER PRIMARY KEY, gid TEXT NOT NULL, name TEXT NOT NULL, tier INTEGER NOT NULL);
         CREATE TABLE release (id INTEGER PRIMARY KEY, gid TEXT NOT NULL, name TEXT NOT NULL, rg_id INTEGER NOT NULL, status INTEGER, release_date TEXT NOT NULL);
         CREATE TABLE track_entry (
             norm_title TEXT NOT NULL,
             raw_title TEXT NOT NULL,
             artist_credit INTEGER NOT NULL,
             release_id INTEGER NOT NULL,
             disc_num INTEGER NOT NULL,
             track_num INTEGER NOT NULL,
             disc_track_count INTEGER NOT NULL,
             length_ms INTEGER
         );",
    )?;

    let tx = conn.transaction()?;
    {
        let mut stmt = tx.prepare("INSERT INTO artist_lookup VALUES (?, ?)")?;
        for (name, id) in &artist_names {
            stmt.execute(params![name, id])?;
        }
    }
    {
        let mut stmt = tx.prepare("INSERT INTO credit_artist VALUES (?, ?, ?)")?;
        for (cid, aids) in &matched_credits {
            let total = *credit_artist_count.get(cid).unwrap_or(&1) as i64;
            for aid in aids {
                stmt.execute(params![cid, aid, total])?;
            }
        }
    }
    {
        let mut stmt = tx.prepare("INSERT INTO release_group VALUES (?, ?, ?, ?)")?;
        for (id, (gid, name, ptype)) in &release_groups {
            let has_secondary = rg_secondary_types
                .get(id)
                .map(|v| !v.is_empty())
                .unwrap_or(false);
            let tier: u8 = if has_secondary {
                3
            } else {
                match ptype {
                    Some(1) => 0, // Studio Album
                    Some(3) => 1, // EP
                    Some(2) => 2, // Single
                    _ => 3,
                }
            };
            stmt.execute(params![id, gid, name, tier])?;
        }
    }
    {
        let mut stmt = tx.prepare("INSERT INTO release VALUES (?, ?, ?, ?, ?, ?)")?;
        for (id, (gid, name, rg_id, status)) in &releases {
            if release_groups.contains_key(rg_id) {
                let date = release_dates
                    .get(id)
                    .map(|s| s.as_str())
                    .unwrap_or("9999-99-99");
                stmt.execute(params![id, gid, name, rg_id, status, date])?;
            }
        }
    }
    {
        let mut stmt = tx.prepare("INSERT INTO track_entry VALUES (?, ?, ?, ?, ?, ?, ?, ?)")?;
        for (norm_title, raw_title, ac, rel_id, disc_pos, pos, mid, length_ms) in track_rows {
            let count = *medium_track_counts.get(&mid).unwrap_or(&1);
            stmt.execute(params![
                norm_title, raw_title, ac, rel_id, disc_pos, pos, count, length_ms
            ])?;
        }
    }

    tx.execute_batch(
        "CREATE INDEX idx_artist_lookup ON artist_lookup(norm_name);
         CREATE INDEX idx_credit_artist ON credit_artist(artist_id, credit_id);
         CREATE INDEX idx_track_norm ON track_entry(norm_title);",
    )?;
    tx.commit()?;
    let db_bytes = std::fs::metadata(db_path).map(|m| m.len()).unwrap_or(0);
    println!(
        "[discog:build] Finished writing {db_path} ({:.2} MB) in {:.1}s",
        db_bytes as f64 / (1024.0 * 1024.0),
        build_start.elapsed().as_secs_f64()
    );
    Ok(())
}

struct Candidate {
    tier: u8,
    foreign_artists: usize,
    credit_size: usize,
    exact_edition: bool,
    is_official: bool,
    disc_num: u32,
    track_num: u32,
    release_date: String,
    diff_ms: u64,
    collection_name: String,
    rg_gid: String,
}

fn collect_candidates_sqlite(
    conn: &Connection,
    local_artist: &str,
    local_title: &str,
    local_duration_ms: u64,
) -> Vec<Candidate> {
    let artist_parts = split_artists_preserving_groups(local_artist);
    let mut primary_ids: HashSet<i64> = HashSet::new();
    let mut all_ids: HashSet<i64> = HashSet::new();
    let Ok(mut stmt_art) =
        conn.prepare_cached("SELECT artist_id FROM artist_lookup WHERE norm_name = ?1")
    else {
        return Vec::new();
    };

    for (idx, part) in artist_parts.iter().enumerate() {
        let full_norm = normalize_alnum_lower(&expand_roman_numerals(part));
        let stripped_norm =
            normalize_alnum_lower(&expand_roman_numerals(&strip_featuring_and_brackets(part)));
        for norm in [full_norm, stripped_norm] {
            if norm.is_empty() {
                continue;
            }
            if let Ok(rows) = stmt_art.query_map(params![norm], |r| r.get::<_, i64>(0)) {
                for id in rows.flatten() {
                    all_ids.insert(id);
                    if idx == 0 {
                        primary_ids.insert(id);
                    }
                }
            }
        }
    }
    if all_ids.is_empty() {
        return Vec::new();
    }
    let secondary_ids: HashSet<i64> = all_ids.difference(&primary_ids).copied().collect();
    let local_has_feat = {
        let lt = local_title.to_lowercase();
        lt.contains("feat.")
            || lt.contains("ft.")
            || lt.contains("feat ")
            || lt.contains("カバー")
            || lt.contains("cover")
    };

    let norm_title = normalize_alnum_lower(&expand_roman_numerals(
        &strip_featuring_and_brackets(local_title),
    ));
    if norm_title.is_empty() {
        return Vec::new();
    }
    let prefix_pat = if norm_title.chars().count() >= 4 {
        format!("{norm_title}%")
    } else {
        norm_title
    };

    let Ok(mut stmt_scoped) = conn.prepare_cached(
        "SELECT DISTINCT
            te.raw_title,
            te.disc_num,
            te.track_num,
            te.disc_track_count,
            te.length_ms,
            r.name,
            r.status,
            r.release_date,
            rg.gid,
            rg.name,
            rg.tier,
            te.artist_credit
         FROM credit_artist ca
         JOIN track_entry te ON te.artist_credit = ca.credit_id
         JOIN release r ON r.id = te.release_id
         JOIN release_group rg ON rg.id = r.rg_id
         WHERE ca.artist_id = ?1 AND te.norm_title LIKE ?2",
    ) else {
        return Vec::new();
    };

    let Ok(mut stmt_cred) =
        conn.prepare_cached("SELECT DISTINCT artist_id FROM credit_artist WHERE credit_id = ?1")
    else {
        return Vec::new();
    };

    let mut candidates: Vec<Candidate> = Vec::new();

    let mut scan_ids = |ids: &HashSet<i64>, candidates: &mut Vec<Candidate>| {
        for &aid in ids {
            let Ok(s_rows) = stmt_scoped.query_map(params![aid, prefix_pat], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, u32>(1)?,
                    row.get::<_, u32>(2)?,
                    row.get::<_, u32>(3)?,
                    row.get::<_, Option<i64>>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, Option<i32>>(6)?,
                    row.get::<_, String>(7)?,
                    row.get::<_, String>(8)?,
                    row.get::<_, String>(9)?,
                    row.get::<_, u8>(10)?,
                    row.get::<_, i64>(11)?,
                ))
            }) else {
                continue;
            };

            for item in s_rows.flatten() {
                let (
                    raw_title,
                    disc_num,
                    track_num,
                    disc_track_count,
                    length_ms,
                    rel_name,
                    status,
                    release_date,
                    rg_gid,
                    rg_name,
                    mut tier,
                    credit_id,
                ) = item;

                let exp_local = expand_roman_numerals(local_title);
                let exp_raw = expand_roman_numerals(&raw_title);
                if !title_matches(&exp_local, &exp_raw) || !version_compatible(&exp_local, &exp_raw)
                {
                    continue;
                }

                let diff_ms = match length_ms {
                    Some(rm) if local_duration_ms > 0 && rm > 0 => {
                        let diff = local_duration_ms.abs_diff(rm as u64);
                        if diff > DURATION_HARD_TOLERANCE_MS {
                            continue;
                        }
                        diff
                    }
                    _ => DURATION_HARD_TOLERANCE_MS / 2,
                };

                if disc_num > 1 && disc_track_count > 0 {
                    tier = 3;
                }

                let mut foreign_artists = 0usize;
                let mut credit_size = 0usize;
                let mut secondary_overlap = 0usize;
                let mut has_unmatched_secondary = false;

                if let Ok(c_rows) = stmt_cred.query_map(params![credit_id], |r| r.get::<_, i64>(0))
                {
                    for cid_aid in c_rows.flatten() {
                        credit_size += 1;
                        if secondary_ids.contains(&cid_aid) {
                            secondary_overlap += 1;
                        }
                        if !all_ids.contains(&cid_aid) {
                            has_unmatched_secondary = true;
                            if primary_ids.is_empty() {
                                foreign_artists += 1;
                            }
                        }
                    }
                }

                if local_has_feat
                    && !secondary_ids.is_empty()
                    && secondary_overlap == 0
                    && has_unmatched_secondary
                {
                    continue;
                }

                let exact_edition =
                    normalize_alnum_lower(&exp_local) == normalize_alnum_lower(&exp_raw);
                let is_official = status == Some(1);
                let collection_name = if rg_name.is_empty() { rel_name } else { rg_name };

                candidates.push(Candidate {
                    tier,
                    foreign_artists,
                    credit_size,
                    exact_edition,
                    is_official,
                    disc_num,
                    track_num,
                    release_date,
                    diff_ms,
                    collection_name,
                    rg_gid,
                });
            }
        }
    };

    if !primary_ids.is_empty() {
        scan_ids(&primary_ids, &mut candidates);
    }
    if candidates.is_empty() {
        scan_ids(&secondary_ids, &mut candidates);
    }

    candidates
}

pub async fn resolve_library<F>(tracks: &mut [TrackInfo], app_data_dir: &Path, mut on_progress: F)
where
    F: FnMut(&[TrackInfo]),
{
    let artist_filter = env::var("DISCOGRAPHY_ARTIST")
        .ok()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    let dry_run = env::var("DISCOGRAPHY_DRY_RUN")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    let full_pass = env::var("DISCOGRAPHY_FULL_PASS")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);

    let db_path = env::var("MB_DB_PATH")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| app_data_dir.join(DEFAULT_DB_PATH));

    if let Ok(dump_path) = env::var("MB_DUMP_PATH") {
        if !dump_path.trim().is_empty()
            && (!db_path.exists() || env::var("MB_REBUILD").is_ok())
        {
            let db_path_str = db_path.to_string_lossy();
            build_pruned_sqlite(dump_path.trim(), &db_path_str, tracks)
                .expect("Failed building pruned MusicBrainz SQLite DB");
        }
    }

    if !db_path.exists() {
        return;
    }
    let Ok(conn) = Connection::open(&db_path) else {
        return;
    };

    println!(
        "[discog] started (v{RESOLVER_VERSION}, local MB SQLite) | total_tracks={} filter={:?} dry_run={} full_pass={}",
        tracks.len(),
        artist_filter,
        dry_run,
        full_pass
    );

    // Phase 1: Seed coverage from already-resolved v13 tracks (unless full_pass),
    // and only query SQLite for tracks that still need evaluation.
    let mut per_track_cands: Vec<(usize, Vec<Candidate>)> = Vec::new();
    let mut rg_coverage: HashMap<String, usize> = HashMap::new();
    let mut queried = 0usize;

    for i in 0..tracks.len() {
        let already_v13 =
            tracks[i].discography_checked && tracks[i].resolver_version == RESOLVER_VERSION;
        if already_v13 && !full_pass {
            if let Some(ref gid) = tracks[i].release_group {
                *rg_coverage.entry(gid.clone()).or_insert(0) += 1;
            }
            continue;
        }

        let artist = tracks[i].artist.as_deref().unwrap_or("").trim();
        let title = tracks[i].title.as_deref().unwrap_or("").trim();
        if artist.is_empty() || title.is_empty() {
            continue;
        }
        let duration_ms = if tracks[i].duration > 0.0 {
            (tracks[i].duration * 1000.0).round() as u64
        } else {
            0
        };
        queried += 1;
        let cands = collect_candidates_sqlite(&conn, artist, title, duration_ms);
        let distinct_rgs: HashSet<String> = cands.iter().map(|c| c.rg_gid.clone()).collect();
        for gid in distinct_rgs {
            *rg_coverage.entry(gid).or_insert(0) += 1;
        }
        per_track_cands.push((i, cands));
    }

    // Phase 2: Rank candidates with library coherence tie-breaking
    let mut processed = 0usize;
    let mut stamped_misses = 0usize;

    for (i, mut cands) in per_track_cands {
        if tracks[i].discography_checked && tracks[i].resolver_version == RESOLVER_VERSION {
            continue;
        }
        let artist = tracks[i].artist.as_deref().unwrap_or("").trim().to_string();
        let title = tracks[i].title.as_deref().unwrap_or("").trim().to_string();
        if let Some(ref filter) = artist_filter {
            if !artist.to_lowercase().contains(filter) {
                continue;
            }
        }

        let is_solo_local = split_artists_preserving_groups(&artist).len() == 1;
        cands.sort_by(|a, b| {
            let cov_a = rg_coverage.get(&a.rg_gid).copied().unwrap_or(0);
            let cov_b = rg_coverage.get(&b.rg_gid).copied().unwrap_or(0);
            let solo_a = is_solo_local && a.credit_size <= 2;
            let solo_b = is_solo_local && b.credit_size <= 2;
            a.tier
                .cmp(&b.tier)
                .then_with(|| b.is_official.cmp(&a.is_official))
                .then_with(|| a.foreign_artists.cmp(&b.foreign_artists))
                .then_with(|| b.exact_edition.cmp(&a.exact_edition))
                .then_with(|| solo_b.cmp(&solo_a))
                .then_with(|| cov_b.cmp(&cov_a))
                .then_with(|| a.disc_num.cmp(&b.disc_num))
                .then_with(|| a.release_date.cmp(&b.release_date))
                .then_with(|| a.diff_ms.cmp(&b.diff_ms))
        });

        let current_album = tracks[i].album.as_deref().unwrap_or("").trim().to_string();

        if let Some(winner) = cands.into_iter().next() {
            println!(
                "[MATCH{}] {} - {} : '{}' -> '{}' (tier {}, disc {}, track {}, rg={})",
                if dry_run { " DRY" } else { "" },
                artist,
                title,
                current_album,
                winner.collection_name,
                winner.tier,
                winner.disc_num,
                winner.track_num,
                winner.rg_gid
            );
            if !dry_run {
                tracks[i].album = Some(winner.collection_name);
                tracks[i].track = Some(winner.track_num);
                tracks[i].disc = Some(winner.disc_num);
                tracks[i].release_group = Some(winner.rg_gid);
                tracks[i].discography_checked = true;
                tracks[i].resolver_version = RESOLVER_VERSION;
                processed += 1;
            }
        } else {
            println!("[NO MATCH] {} - {}", artist, title);
            if !dry_run {
                tracks[i].discography_checked = true;
                tracks[i].resolver_version = RESOLVER_VERSION;
                stamped_misses += 1;
            }
        }
    }

    if !dry_run && (processed > 0 || stamped_misses > 0) {
        on_progress(tracks);
    }

    println!(
        "[discog] finished (queried={queried}, updated={processed}, stamped_misses={stamped_misses})"
    );
}
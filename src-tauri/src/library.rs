use crate::core::TrackInfo;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
};

static SEEKFIX_LOCK: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct LibraryStore {
    pub version: u32,
    pub folders: Vec<String>,
    pub tracks: HashMap<String, TrackInfo>,
}

/// Normalize a path for deduping & comparison.
/// On Windows, canonicalize() resolves symlinks/.. and casing is lowered for comparison.
pub fn norm_key(p: &Path) -> String {
    let canon = p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    let s = canon.to_string_lossy().into_owned();
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s
    }
}

/// Returns true if `child` is the same path as `parent` or lives inside it.
fn is_same_or_inside(child: &Path, parent: &Path) -> bool {
    let c = norm_key(child);
    let p = norm_key(parent);
    if c == p {
        return true;
    }
    let sep = if cfg!(windows) { '\\' } else { '/' };
    let prefix = if p.ends_with(sep) { p } else { format!("{p}{sep}") };
    c.starts_with(&prefix)
}

/// Adds a folder to `store.folders` while pruning duplicates/overlaps:
/// - ignores exact duplicates or subfolders already covered by a parent
/// - replaces any existing subfolders if the new folder is their parent
pub fn merge_folder(store: &mut LibraryStore, new_root: &Path) -> bool {
    if store.folders.iter().any(|f| is_same_or_inside(new_root, Path::new(f))) {
        return false;
    }
    store.folders.retain(|f| !is_same_or_inside(Path::new(f), new_root));
    store.folders.push(
        new_root
            .canonicalize()
            .unwrap_or_else(|_| new_root.to_path_buf())
            .to_string_lossy()
            .into_owned(),
    );
    true
}

pub fn load(file: &Path) -> LibraryStore {
    let Ok(bytes) = fs::read(file) else {
        return LibraryStore { version: 1, ..Default::default() };
    };
    serde_json::from_slice(&bytes).unwrap_or(LibraryStore { version: 1, ..Default::default() })
}

pub fn save(file: &Path, store: &LibraryStore) -> Result<(), String> {
    let tmp = file.with_extension("json.tmp");
    let data = serde_json::to_vec_pretty(store).map_err(|e| e.to_string())?;
    fs::write(&tmp, data).map_err(|e| e.to_string())?;
    fs::rename(&tmp, file).map_err(|e| e.to_string())
}

pub fn sorted_tracks(store: &LibraryStore) -> Vec<TrackInfo> {
    let mut v: Vec<TrackInfo> = store.tracks.values().cloned().collect();
    v.sort_by(|a, b| a.path.to_lowercase().cmp(&b.path.to_lowercase()));
    v
}

/// Fast header check: returns true if a FLAC file contains a SEEKTABLE (type 3) metadata block.
pub fn has_flac_seektable(path: &Path) -> bool {
    let Ok(mut f) = File::open(path) else {
        return true; // unreadable -> skip
    };
    let mut magic = [0u8; 4];
    if f.read_exact(&mut magic).is_err() || &magic != b"fLaC" {
        return true; // not a FLAC stream -> skip
    }
    loop {
        let mut hdr = [0u8; 4];
        if f.read_exact(&mut hdr).is_err() {
            return false;
        }
        let is_last = (hdr[0] & 0x80) != 0;
        let block_type = hdr[0] & 0x7F;
        if block_type == 3 {
            return true;
        }
        let len = ((hdr[1] as u64) << 16) | ((hdr[2] as u64) << 8) | (hdr[3] as u64);
        if is_last {
            return false;
        }
        if f.seek(SeekFrom::Current(len as i64)).is_err() {
            return false;
        }
    }
}

/// Remuxes a single FLAC file with ffmpeg `-c copy` if it is missing a SEEKTABLE.
/// Safe to call on any audio path; non-FLACs and already-seekable FLACs are skipped immediately.
pub fn ensure_flac_seektable(path: &Path) {
    let is_flac = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("flac"))
        .unwrap_or(false);
    if !is_flac || !path.exists() || has_flac_seektable(path) {
        return;
    }

    // Use a unique temp name so concurrent runs never collide on the same file.
    let pid = std::process::id();
    let tid = format!("{:?}", std::thread::current().id());
    let tmp = path.with_extension(format!(
        "seekfix.{pid}.{}.flac",
        tid.replace(|c: char| !c.is_alphanumeric(), "")
    ));
    let _ = fs::remove_file(&tmp);

    let mut cmd = Command::new("ffmpeg");
    cmd.args(["-y", "-loglevel", "error", "-i"])
        .arg(path)
        .args(["-map", "0", "-c", "copy", "-map_metadata", "0"])
        .arg(&tmp);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }

    match cmd.status() {
        Ok(st) if st.success() && tmp.exists() => {
            if let Err(e) = fs::rename(&tmp, path) {
                eprintln!("[seekfix] rename failed for {}: {e}", path.display());
                let _ = fs::remove_file(&tmp);
            }
        }
        Ok(st) => {
            eprintln!(
                "[seekfix] ffmpeg exited with {st} (tmp exists: {}) for {}",
                tmp.exists(),
                path.display()
            );
            let _ = fs::remove_file(&tmp);
        }
        Err(e) => {
            eprintln!("[seekfix] failed to run ffmpeg for {}: {e}", path.display());
            let _ = fs::remove_file(&tmp);
        }
    }
}

/// Checks a list of track paths in a background thread and adds missing FLAC seek tables.
pub fn ensure_flac_seektable_batch(paths: Vec<PathBuf>) {
    std::thread::spawn(move || {
        let Ok(_guard) = SEEKFIX_LOCK.try_lock() else {
            return; // another seekfix pass is already running
        };
        for p in paths {
            ensure_flac_seektable(&p);
        }
    });
}
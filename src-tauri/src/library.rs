use crate::core::TrackInfo;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, fs, path::Path};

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
    let prefix = if p.ends_with(sep) {
        p
    } else {
        format!("{p}{sep}")
    };
    c.starts_with(&prefix)
}

/// Adds a folder to `store.folders` while pruning duplicates/overlaps:
/// - ignores exact duplicates or subfolders already covered by a parent
/// - replaces any existing subfolders if the new folder is their parent
pub fn merge_folder(store: &mut LibraryStore, new_root: &Path) -> bool {
    if store
        .folders
        .iter()
        .any(|f| is_same_or_inside(new_root, Path::new(f)))
    {
        return false;
    }
    store
        .folders
        .retain(|f| !is_same_or_inside(Path::new(f), new_root));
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
        return LibraryStore {
            version: 1,
            ..Default::default()
        };
    };
    serde_json::from_slice(&bytes).unwrap_or(LibraryStore {
        version: 1,
        ..Default::default()
    })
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
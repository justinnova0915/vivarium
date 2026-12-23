mod core;
mod library;

use std::{path::PathBuf, sync::Mutex};
use tauri::{ipc::Response, AppHandle, Manager, State};

#[derive(Default)]
struct Allowed(Mutex<Vec<PathBuf>>);

fn cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let d = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("art");
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}

fn library_file(app: &AppHandle) -> Result<PathBuf, String> {
    let d = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d.join("library.json"))
}

fn sync_allowed(allowed: &State<'_, Allowed>, store: &library::LibraryStore) {
    let mut guard = allowed.0.lock().unwrap();
    guard.clear();
    for f in &store.folders {
        guard.push(PathBuf::from(f));
    }
}

#[tauri::command]
fn load_library(app: AppHandle, allowed: State<'_, Allowed>) -> Result<Vec<core::TrackInfo>, String> {
    let file = library_file(&app)?;
    let store = library::load(&file);
    sync_allowed(&allowed, &store);
    Ok(library::sorted_tracks(&store))
}

#[tauri::command]
async fn add_folder(app: AppHandle, allowed: State<'_, Allowed>, path: String) -> Result<Vec<core::TrackInfo>, String> {
    let file = library_file(&app)?;
    let cache = cache_dir(&app)?;
    let root = PathBuf::from(&path);

    let mut store = library::load(&file);
    library::merge_folder(&mut store, &root);

    let scanned = tauri::async_runtime::spawn_blocking(move || core::scan(&root, &cache))
        .await
        .map_err(|e| e.to_string())?;

    for t in scanned {
        let key = library::norm_key(std::path::Path::new(&t.path));
        store.tracks.insert(key, t);
    }

    library::save(&file, &store)?;
    sync_allowed(&allowed, &store);
    Ok(library::sorted_tracks(&store))
}

#[tauri::command]
fn remove_folder(app: AppHandle, allowed: State<'_, Allowed>, path: String) -> Result<Vec<core::TrackInfo>, String> {
    let file = library_file(&app)?;
    let target = library::norm_key(std::path::Path::new(&path));
    let mut store = library::load(&file);

    store.folders.retain(|f| library::norm_key(std::path::Path::new(f)) != target);
    store.tracks.retain(|_, t| {
        let tk = library::norm_key(std::path::Path::new(&t.path));
        let sep = if cfg!(windows) { '\\' } else { '/' };
        let prefix = if target.ends_with(sep) { target.clone() } else { format!("{target}{sep}") };
        tk != target && !tk.starts_with(&prefix)
    });

    library::save(&file, &store)?;
    sync_allowed(&allowed, &store);
    Ok(library::sorted_tracks(&store))
}

#[tauri::command]
async fn scan_folder(app: AppHandle, allowed: State<'_, Allowed>, path: String) -> Result<Vec<core::TrackInfo>, String> {
    add_folder(app, allowed, path).await
}

/// Raw bytes for audio / images. Only files under a scanned folder or the art cache.
#[tauri::command]
fn read_file(app: AppHandle, allowed: State<'_, Allowed>, path: String) -> Result<Response, String> {
    let p = PathBuf::from(&path).canonicalize().map_err(|e| e.to_string())?;
    let mut ok = allowed
        .0
        .lock()
        .unwrap()
        .iter()
        .filter_map(|r| r.canonicalize().ok())
        .any(|r| p.starts_with(r));
    if !ok {
        if let Ok(c) = cache_dir(&app).and_then(|c| c.canonicalize().map_err(|e| e.to_string())) {
            ok = p.starts_with(c);
        }
    }
    if !ok {
        return Err("path not allowed".into());
    }
    std::fs::read(p).map(Response::new).map_err(|e| e.to_string())
}

#[tauri::command]
async fn fetch_art(app: AppHandle, artist: String, title: String, album: String, attempt: usize) -> Result<Option<core::Found>, String> {
    let cache = cache_dir(&app)?;
    Ok(core::fetch_art(&artist, &title, &album, attempt, &cache).await)
}

#[tauri::command]
fn import_art(app: AppHandle, src: String) -> Result<String, String> {
    core::import_art(&PathBuf::from(src), &cache_dir(&app)?)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(Allowed::default())
        .invoke_handler(tauri::generate_handler![
            load_library,
            add_folder,
            remove_folder,
            scan_folder,
            read_file,
            fetch_art,
            import_art
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
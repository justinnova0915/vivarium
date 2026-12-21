mod core;

use std::{path::PathBuf, sync::Mutex};
use tauri::{ipc::Response, AppHandle, Manager, State};

#[derive(Default)]
struct Allowed(Mutex<Vec<PathBuf>>);

fn cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let d = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("art");
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}

#[tauri::command]
async fn scan_folder(app: AppHandle, allowed: State<'_, Allowed>, path: String) -> Result<Vec<core::TrackInfo>, String> {
    let root = PathBuf::from(&path);
    let cache = cache_dir(&app)?;
    allowed.0.lock().unwrap().push(root.clone());
    tauri::async_runtime::spawn_blocking(move || core::scan(&root, &cache))
        .await
        .map_err(|e| e.to_string())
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
        .plugin(tauri_plugin_opener::init()) // remove this line if your project doesn't have the opener plugin
        .plugin(tauri_plugin_dialog::init())
        .manage(Allowed::default())
        .invoke_handler(tauri::generate_handler![scan_folder, read_file, fetch_art, import_art])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

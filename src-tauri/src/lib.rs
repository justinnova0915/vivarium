mod audio;
mod core;
mod discord;
mod discography;
mod library;
mod lyrics;
mod press;
mod watcher;

use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};
use tauri::{ipc::Response, AppHandle, Emitter, Manager, State};

#[derive(Default)]
struct Allowed(Mutex<Vec<PathBuf>>);

static RESOLVING: AtomicBool = AtomicBool::new(false);
static PENDING_RESOLVE: AtomicBool = AtomicBool::new(false);

fn cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let d = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("art");
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}

fn lyrics_cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let d = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("lyrics");
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}

/// returns path to library JSON file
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

fn folder_prefix(dir: &std::path::Path) -> String {
    let target = library::norm_key(dir);
    let sep = if cfg!(windows) { '\\' } else { '/' };
    if target.ends_with(sep) {
        target
    } else {
        format!("{target}{sep}")
    }
}

fn copy_resolved(from: &core::TrackInfo, to: &mut core::TrackInfo) {
    if to.album_locked {
        return;
    }
    to.album = from.album.clone();
    to.disc = from.disc;
    to.track = from.track;
    to.release_group = from.release_group.clone();
    to.discography_checked = from.discography_checked;
    to.resolver_version = from.resolver_version;
    to.album_locked = from.album_locked;
}

/// Writes only the resolver's fields, so a concurrent rescan isn't reverted.
fn save_resolved(
    file: &std::path::Path,
    tracks: &[core::TrackInfo],
) -> Result<library::LibraryStore, String> {
    let file = file.to_path_buf();
    let mut store = library::load(&file);
    for t in tracks
        .iter()
        .filter(|t| t.resolver_version == discography::RESOLVER_VERSION)
    {
        let key = library::norm_key(std::path::Path::new(&t.path));
        if let Some(stored) = store.tracks.get_mut(&key) {
            if !stored.album_locked {
                copy_resolved(t, stored);
            }
        }
    }
    library::save(&file, &store)?;
    Ok(store)
}

/// Clears the "already running" flag on every exit, and drains any queued pass.
struct ResolveGuard<'a> {
    app: &'a AppHandle,
}

impl Drop for ResolveGuard<'_> {
    fn drop(&mut self) {
        RESOLVING.store(false, Ordering::SeqCst);
        if PENDING_RESOLVE.swap(false, Ordering::SeqCst) {
            let app = self.app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = run_discography_pass(&app).await;
            });
        }
    }
}

pub(crate) async fn run_discography_pass(app: &AppHandle) -> Result<Vec<core::TrackInfo>, String> {
    if RESOLVING.swap(true, Ordering::SeqCst) {
        PENDING_RESOLVE.store(true, Ordering::SeqCst);
        println!("[discog] already running, queued follow-up pass");
        let file = library_file(app)?;
        return Ok(library::sorted_tracks(&library::load(&file)));
    }

    let _guard = ResolveGuard { app };

    let app_data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&app_data_dir).map_err(|e| e.to_string())?;
    let file = app_data_dir.join("library.json");
    let mut tracks: Vec<core::TrackInfo> = library::load(&file).tracks.values().cloned().collect();

    discography::resolve_library(&mut tracks, &app_data_dir, |updated| {
        if let Err(e) = save_resolved(&file, updated) {
            println!("[discog] could not save: {e}");
        }
    })
    .await;

    let store = save_resolved(&file, &tracks)?;
    let _ = app.emit("discography-updated", ());
    Ok(library::sorted_tracks(&store))
}

/// Drops any tracked files that no longer exist on disk.
fn prune_missing(store: &mut library::LibraryStore) -> bool {
    let before = store.tracks.len();
    store
        .tracks
        .retain(|_, t| std::path::Path::new(&t.path).exists());
    store.tracks.len() != before
}

#[tauri::command]
async fn load_library(
    app: AppHandle,
    allowed: State<'_, Allowed>,
) -> Result<Vec<core::TrackInfo>, String> {
    let file = library_file(&app)?;
    let (store, tracks) = tauri::async_runtime::spawn_blocking(move || {
        let mut store = library::load(&file);
        if prune_missing(&mut store) {
            let _ = library::save(&file, &store);
        }
        let tracks = library::sorted_tracks(&store);
        (store, tracks)
    })
    .await
    .map_err(|e| e.to_string())?;

    sync_allowed(&allowed, &store);
    Ok(tracks)
}

#[tauri::command]
async fn add_folder(
    app: AppHandle,
    allowed: State<'_, Allowed>,
    path: String,
) -> Result<Vec<core::TrackInfo>, String> {
    let file = library_file(&app)?;
    let cache = cache_dir(&app)?;
    let root = PathBuf::from(&path);

    let scan_root = root.clone();
    let scanned = tauri::async_runtime::spawn_blocking(move || core::scan(&scan_root, &cache))
        .await
        .map_err(|e| e.to_string())?;

    // Load after scanning, so progress saved during the scan isn't overwritten.
    let mut store = library::load(&file);
    library::merge_folder(&mut store, &root);

    // Remove stale entries that used to live under this folder before inserting the fresh scan.
    let prefix = folder_prefix(std::path::Path::new(&path));
    let previous = store.tracks.clone();
    store.tracks.retain(|_, t| {
        let tk = library::norm_key(std::path::Path::new(&t.path));
        !tk.starts_with(&prefix)
    });

    for mut t in scanned {
        let key = library::norm_key(std::path::Path::new(&t.path));
        // Always keep manually locked song assignments; otherwise keep unchanged v13 resolves.
        if let Some(old) = previous.get(&key) {
            if old.album_locked {
                t.album = old.album.clone();
                t.disc = old.disc;
                t.track = old.track;
                t.release_group = old.release_group.clone();
                t.discography_checked = true;
                t.resolver_version = discography::RESOLVER_VERSION;
                t.album_locked = true;
            } else if old.resolver_version == discography::RESOLVER_VERSION
                && old.title == t.title
                && old.artist == t.artist
                && old.tag_album == t.tag_album
            {
                copy_resolved(old, &mut t);
            }
        }
        store.tracks.insert(key, t);
    }

    prune_missing(&mut store);
    library::save(&file, &store)?;
    sync_allowed(&allowed, &store);

    let has_unchecked = store.tracks.values().any(|t| {
        !t.album_locked
            && !(t.discography_checked && t.resolver_version == discography::RESOLVER_VERSION)
    });
    if has_unchecked {
        let app_discog = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(e) = run_discography_pass(&app_discog).await {
                println!("[discog] post-scan pass failed: {e}");
            }
        });
    }

    Ok(library::sorted_tracks(&store))
}

#[tauri::command]
fn remove_folder(
    app: AppHandle,
    allowed: State<'_, Allowed>,
    path: String,
) -> Result<Vec<core::TrackInfo>, String> {
    let file = library_file(&app)?;
    let target = library::norm_key(std::path::Path::new(&path));
    let prefix = folder_prefix(std::path::Path::new(&path));
    let mut store = library::load(&file);

    store
        .folders
        .retain(|f| library::norm_key(std::path::Path::new(f)) != target);
    store.tracks.retain(|_, t| {
        let tk = library::norm_key(std::path::Path::new(&t.path));
        tk != target && !tk.starts_with(&prefix)
    });

    library::save(&file, &store)?;
    sync_allowed(&allowed, &store);
    Ok(library::sorted_tracks(&store))
}

#[tauri::command]
async fn scan_folder(
    app: AppHandle,
    allowed: State<'_, Allowed>,
    path: String,
) -> Result<Vec<core::TrackInfo>, String> {
    add_folder(app, allowed, path).await
}

#[tauri::command]
fn set_track_album(
    app: AppHandle,
    allowed: State<'_, Allowed>,
    path: String,
    album: Option<String>,
    lock: bool,
) -> Result<Vec<core::TrackInfo>, String> {
    let file = library_file(&app)?;
    let key = library::norm_key(std::path::Path::new(&path));
    let mut store = library::load(&file);

    let cleaned = album.and_then(|a| {
        let t = a.trim().to_string();
        if t.is_empty() {
            None
        } else {
            Some(t)
        }
    });

    if let Some(track) = store.tracks.get_mut(&key) {
        track.album = cleaned;
        track.album_locked = lock;
        if lock {
            track.discography_checked = true;
            track.resolver_version = discography::RESOLVER_VERSION;
        }
    } else {
        return Err("Track not found in library.".into());
    }

    library::save(&file, &store)?;
    sync_allowed(&allowed, &store);
    let _ = app.emit("library-changed", ());
    Ok(library::sorted_tracks(&store))
}

/// Raw bytes for audio / images. Only files under a scanned folder, the art cache, or Music/Vivarium.
#[tauri::command]
fn read_file(
    app: AppHandle,
    allowed: State<'_, Allowed>,
    path: String,
) -> Result<Response, String> {
    let p = PathBuf::from(&path)
        .canonicalize()
        .map_err(|e| e.to_string())?;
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
        if let Ok(v) = app
            .path()
            .audio_dir()
            .map_err(|e| e.to_string())
            .map(|d| d.join("Vivarium"))
            .and_then(|d| d.canonicalize().map_err(|e| e.to_string()))
        {
            ok = p.starts_with(v);
        }
    }
    if !ok {
        return Err("path not allowed".into());
    }
    std::fs::read(p).map(Response::new).map_err(|e| e.to_string())
}

#[tauri::command]
async fn fetch_art(
    app: AppHandle,
    artist: String,
    title: String,
    album: String,
    attempt: usize,
) -> Result<Option<core::Found>, String> {
    let cache = cache_dir(&app)?;
    Ok(core::fetch_art(&artist, &title, &album, attempt, &cache).await)
}

#[tauri::command]
fn import_art(app: AppHandle, src: String) -> Result<String, String> {
    core::import_art(&PathBuf::from(src), &cache_dir(&app)?)
}

#[tauri::command]
async fn get_lyrics(
    app: AppHandle,
    path: String,
    artist: String,
    title: String,
    album: String,
    duration: f64,
    force_refresh: bool,
) -> Result<lyrics::LyricsResult, String> {
    let cache = lyrics_cache_dir(&app)?;
    Ok(lyrics::get_lyrics(
        &PathBuf::from(path),
        &artist,
        &title,
        &album,
        duration,
        &cache,
        force_refresh,
    )
    .await)
}

#[tauri::command]
fn audio_load(player: State<'_, audio::AudioPlayer>, path: String) {
    player.load(path);
}

#[tauri::command]
fn audio_play(player: State<'_, audio::AudioPlayer>) {
    player.play();
}

#[tauri::command]
fn audio_pause(player: State<'_, audio::AudioPlayer>) {
    player.pause();
}

#[tauri::command]
fn audio_seek(player: State<'_, audio::AudioPlayer>, secs: f64) {
    player.seek(secs);
}

#[tauri::command]
fn audio_stop(player: State<'_, audio::AudioPlayer>) {
    player.stop();
}

#[tauri::command]
fn audio_state(player: State<'_, audio::AudioPlayer>) -> audio::AudioState {
    player.get_state()
}

#[tauri::command]
fn audio_analysis(player: State<'_, audio::AudioPlayer>) -> tauri::ipc::Response {
    let a = player.get_analysis();
    // Header (6 f32s): playing, position, duration, ended, level_l, level_r
    // Followed by: wave_l (512), wave_r (512), scope (240), spectrum (16)
    let mut out = Vec::with_capacity((6 + 512 + 512 + 240 + 16) * 4);
    let mut push_f32 = |v: f32| out.extend_from_slice(&v.to_le_bytes());

    push_f32(if a.playing { 1.0 } else { 0.0 });
    push_f32(a.position as f32);
    push_f32(a.duration as f32);
    push_f32(if a.ended { 1.0 } else { 0.0 });
    push_f32(a.level_l);
    push_f32(a.level_r);
    for &v in &a.wave_l {
        push_f32(v);
    }
    for &v in &a.wave_r {
        push_f32(v);
    }
    for &v in &a.scope {
        push_f32(v);
    }
    for &v in &a.spectrum {
        push_f32(v);
    }

    tauri::ipc::Response::new(out)
}

#[tauri::command]
async fn resolve_discography(app: AppHandle) -> Result<Vec<core::TrackInfo>, String> {
    run_discography_pass(&app).await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(Allowed::default())
        .manage(watcher::LibWatcher(std::sync::Mutex::new(None)))
        .manage(audio::AudioPlayer::new())
        .manage(discord::DiscordState::new())
        .setup(move |app| {
            let app_handle = app.handle().clone();
            let folders: Vec<PathBuf> = library_file(&app_handle)
                .map(|file| {
                    library::load(&file)
                        .folders
                        .into_iter()
                        .map(PathBuf::from)
                        .collect()
                })
                .unwrap_or_default();
            let w = watcher::start(folders, move || {
                let _ = app_handle.emit("library-changed", ());
            })?;
            *app.state::<watcher::LibWatcher>().0.lock().unwrap() = Some(w);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            load_library,
            add_folder,
            remove_folder,
            scan_folder,
            resolve_discography,
            set_track_album,
            read_file,
            fetch_art,
            import_art,
            get_lyrics,
            press::press_start,
            audio_load,
            audio_play,
            audio_pause,
            audio_seek,
            audio_stop,
            audio_state,
            audio_analysis,
            discord::discord_set_playing,
            discord::discord_clear,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
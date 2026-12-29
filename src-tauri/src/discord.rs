use discord_rich_presence::{activity, DiscordIpc, DiscordIpcClient};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const CLIENT_ID: &str = "1587110196520554598";

pub struct DiscordState {
    client: Mutex<Option<DiscordIpcClient>>,
    art_cache: Mutex<HashMap<String, String>>,
}

impl DiscordState {
    pub fn new() -> Self {
        Self {
            client: Mutex::new(None),
            art_cache: Mutex::new(HashMap::new()),
        }
    }
}

fn ensure_connected(guard: &mut Option<DiscordIpcClient>) -> Result<&mut DiscordIpcClient, String> {
    if guard.is_none() {
        let mut client = DiscordIpcClient::new(CLIENT_ID);
        client
            .connect()
            .map_err(|e| format!("Failed to connect to Discord: {e}"))?;
        *guard = Some(client);
    }
    Ok(guard.as_mut().unwrap())
}

async fn upload_art_if_needed(
    art_path: &str,
    cache: &Mutex<HashMap<String, String>>,
) -> Option<String> {
    if art_path.starts_with("https://") || art_path.starts_with("http://") {
        return Some(art_path.to_string());
    }

    if let Ok(map) = cache.lock() {
        if let Some(url) = map.get(art_path) {
            return Some(url.clone());
        }
    }

    let bytes = match std::fs::read(art_path) {
        Ok(b) => b,
        Err(e) => {
            println!("[discord] failed to read {art_path}: {e}");
            return None;
        }
    };

    let file_name = std::path::Path::new(art_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("cover.jpg")
        .to_string();

    let form = reqwest::multipart::Form::new().part(
        "file",
        reqwest::multipart::Part::bytes(bytes).file_name(file_name),
    );

    let res = match reqwest::Client::new()
        .post("https://tmpfiles.org/api/v1/upload")
        .multipart(form)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            println!("[discord] upload request failed: {e:?}");
            return None;
        }
    };

    let status = res.status();
    let body = res.text().await.unwrap_or_default();
    println!("[discord] tmpfiles response ({status}): {body}");

    let json: serde_json::Value = serde_json::from_str(&body).ok()?;
    let page_url = json["data"]["url"].as_str()?;

    // Fetch the HTML page and pull the signed /dl/... image URL out of it
    let html = reqwest::Client::new()
        .get(page_url)
        .send()
        .await
        .ok()?
        .text()
        .await
        .ok()?;

    let marker = "https://tmpfiles.org/dl/";
    let start = html.find(marker)?;
    let rest = &html[start..];
    let end = rest.find(['"', '\'', ' ', '<', '>'])?;
    let direct_url = rest[..end].to_string();

    println!("[discord] direct_url = {direct_url}");

    if direct_url.starts_with("https://") {
        if let Ok(mut map) = cache.lock() {
            map.insert(art_path.to_string(), direct_url.clone());
        }
        Some(direct_url)
    } else {
        None
    }
}

#[tauri::command]
pub async fn discord_set_playing(
    state: tauri::State<'_, DiscordState>,
    title: String,
    artist: String,
    album: String,
    duration_secs: f64,
    elapsed_secs: f64,
    is_playing: bool,
    art_path: Option<String>,
) -> Result<(), String> {
    println!("[discord] art_path = {:?}", art_path);
    let large_img = match art_path.as_deref() {
        Some(p) if !p.is_empty() => upload_art_if_needed(p, &state.art_cache)
            .await
            .unwrap_or_else(|| "vivarium_logo".to_string()),
        _ => "vivarium_logo".to_string(),
    };

    let mut guard = state.client.lock().map_err(|e| e.to_string())?;
    let client = ensure_connected(&mut guard)?;

    let mut payload = activity::Activity::new()
        .activity_type(activity::ActivityType::Listening)
        .details(&title)
        .state(&artist)
        .assets(
            activity::Assets::new()
                .large_image(&large_img)
                .large_text(&album)
                .small_image(if is_playing { "icon_play" } else { "icon_pause" })
                .small_text(if is_playing { "Playing" } else { "Paused" }),
        );

    if is_playing && duration_secs > 0.0 {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64;
        let start = now - elapsed_secs.max(0.0) as i64;
        let end = start + duration_secs as i64;

        payload = payload.timestamps(activity::Timestamps::new().start(start).end(end));
    }

    if client.set_activity(payload.clone()).is_err() {
        *guard = None;
        let client = ensure_connected(&mut guard)?;
        client
            .set_activity(payload)
            .map_err(|e| format!("Failed to set activity: {e}"))?;
    }

    Ok(())
}

#[tauri::command]
pub fn discord_clear(state: tauri::State<DiscordState>) -> Result<(), String> {
    let mut guard = state.client.lock().map_err(|e| e.to_string())?;
    if let Some(client) = guard.as_mut() {
        let _ = client.clear_activity();
    }
    Ok(())
}
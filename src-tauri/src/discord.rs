use discord_rich_presence::{activity, DiscordIpc, DiscordIpcClient};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const CLIENT_ID: &str = "1587110196520554598";

pub struct DiscordState(pub Mutex<Option<DiscordIpcClient>>);

impl DiscordState {
    pub fn new() -> Self {
        Self(Mutex::new(None))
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

#[tauri::command]
pub fn discord_set_playing(
    state: tauri::State<DiscordState>,
    title: String,
    artist: String,
    album: String,
    duration_secs: f64,
    elapsed_secs: f64,
    is_playing: bool,
) -> Result<(), String> {
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    let client = ensure_connected(&mut guard)?;

    let mut payload = activity::Activity::new()
        .activity_type(activity::ActivityType::Listening)
        .details(&title)
        .state(&artist)
        .assets(
            activity::Assets::new()
                .large_image("vivarium_logo")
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

    // If Discord was restarted, the IPC pipe drops — reconnect once and retry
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
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    if let Some(client) = guard.as_mut() {
        let _ = client.clear_activity();
    }
    Ok(())
}
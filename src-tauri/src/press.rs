use serde::Serialize;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use tauri::{ipc::Channel, AppHandle, Emitter, Manager};

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PressEvent {
    Meta { index: usize, total: usize, title: String, artist: String },
    Progress { index: usize, pct: f32, speed: String, size: String, eta: String },
    File { path: String, thumb: Option<String>, title: String, artist: String },
}

#[derive(Serialize)]
pub struct PressResult {
    dir: String,
    failed: usize,
}

fn ytdlp() -> Command {
    let mut c = Command::new("yt-dlp");
    c.args(["--encoding", "utf-8", "--no-playlist"]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // no console window
    }
    c
}

/// Runs yt-dlp, handing each stdout line to `on_line`. Err carries the last error line.
fn run(mut cmd: Command, mut on_line: impl FnMut(&str)) -> Result<(), String> {
    let mut child = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Couldn't start yt-dlp: {e}"))?;
    let mut stderr = child.stderr.take().ok_or("no stderr")?;
    let errors = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stderr.read_to_end(&mut buf);
        String::from_utf8_lossy(&buf).into_owned()
    });
    let stdout = child.stdout.take().ok_or("no stdout")?;
    for line in BufReader::new(stdout).split(b'\n').map_while(Result::ok) {
        on_line(String::from_utf8_lossy(&line).trim_end_matches('\r'));
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    let err = errors.join().unwrap_or_default();
    if status.success() {
        Ok(())
    } else {
        Err(err.lines().rev().find(|l| l.starts_with("ERROR")).unwrap_or("Download failed.").to_string())
    }
}

/// Moves the sidecar thumbnail into the app art cache and removes it from the album folder.
fn move_thumb_to_cache(thumb: &Path, cache_dir: &Path) -> Option<String> {
    if !thumb.exists() {
        return None;
    }
    let cached = crate::core::import_art(thumb, cache_dir).ok();
    let _ = std::fs::remove_file(thumb);
    cached
}

fn download(
    url: &str,
    dir: &Path,
    cache_dir: &Path,
    index: usize,
    total: usize,
    ch: &Channel<PressEvent>,
) -> Result<(), String> {
    let mut title = String::new();
    let mut artist = String::new();
    let mut file: Option<PathBuf> = None;
    let output_tpl = if total > 1 {
        format!("%(album,playlist_title,title).100B/{:02} - %(title).150B [%(id)s].%(ext)s", index + 1)
    } else {
        "%(album,playlist_title,title).100B/%(title).150B [%(id)s].%(ext)s".to_string()
    };
    let mut cmd = ytdlp();
    cmd.args(["-f", "bestaudio/best", "-x", "--audio-format", "flac", "--audio-quality", "0"])
        .args(["--embed-metadata", "--embed-thumbnail"])
        .args(["--write-thumbnail", "--convert-thumbnails", "jpg"])
        .args(["--no-simulate", "--progress", "--newline"])
        .args(["--progress-template", "download:PRG\t%(progress._percent_str)s\t%(progress._speed_str)s\t%(progress._total_bytes_str)s\t%(progress._eta_str)s"])
        .args(["--print", "before_dl:META\t%(title)s\t%(artist,uploader|)s"])
        .args(["--print", "after_move:FILE\t%(filepath)s"])
        .arg("-P")
        .arg(dir)
        .args(["-o", &output_tpl, "--", url]);

    run(cmd, |line| {
        let f: Vec<&str> = line.split('\t').collect();
        match f.as_slice() {
            ["META", t, a] => {
                title = t.to_string();
                artist = a.to_string();
                let _ = ch.send(PressEvent::Meta { index, total, title: title.clone(), artist: artist.clone() });
            }
            ["PRG", pct, speed, size, eta] => {
                let _ = ch.send(PressEvent::Progress {
                    index,
                    pct: pct.trim().trim_end_matches('%').parse().unwrap_or(0.0),
                    speed: speed.trim().into(),
                    size: size.trim().into(),
                    eta: eta.trim().into(),
                });
            }
            ["FILE", p] => file = Some(PathBuf::from(p)),
            _ => {}
        }
    })?;

    let file = file.ok_or("yt-dlp finished without saving a file.")?;
    let thumb = move_thumb_to_cache(&file.with_extension("jpg"), cache_dir);
    let _ = ch.send(PressEvent::File {
        path: file.to_string_lossy().into_owned(),
        thumb,
        title,
        artist,
    });
    Ok(())
}

#[tauri::command]
pub async fn press_start(app: AppHandle, url: String, on_event: Channel<PressEvent>) -> Result<PressResult, String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("Paste a full web link.".into());
    }
    let dir = app.path().audio_dir().map_err(|e| e.to_string())?.join("Vivarium");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let cache_dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("art");
    std::fs::create_dir_all(&cache_dir).map_err(|e| e.to_string())?;
    let app_bg = app.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let mut urls = Vec::new();
        let mut list = ytdlp();
        list.args(["--flat-playlist", "--print", "%(webpage_url,url)s", "--", &url]);
        run(list, |l| {
            if l.starts_with("http") {
                urls.push(l.to_string())
            }
        })?;

        let total = urls.len();
        let mut failed = 0;
        let mut last_error = String::from("Nothing to download.");
        for (index, u) in urls.iter().enumerate() {
            if let Err(e) = download(u, &dir, &cache_dir, index, total, &on_event) {
                failed += 1;
                last_error = e;
            }
        }
        if failed == total {
            return Err(last_error);
        }
        let _ = app_bg.emit("library-changed", ());
        Ok(PressResult { dir: dir.to_string_lossy().into_owned(), failed })
    })
    .await
    .map_err(|e| e.to_string())?
}
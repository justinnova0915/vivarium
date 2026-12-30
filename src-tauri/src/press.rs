use serde::Serialize;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use tauri::{ipc::Channel, AppHandle, Emitter, Manager};

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PressEvent {
    Meta {
        index: usize,
        total: usize,
        title: String,
        artist: String,
    },
    Progress {
        index: usize,
        pct: f32,
        speed: String,
        size: String,
        eta: String,
    },
    File {
        path: String,
        thumb: Option<String>,
        title: String,
        artist: String,
    },
}

#[derive(Serialize)]
pub struct PressResult {
    dir: String,
    failed: usize,
}

struct ToolPaths {
    ytdlp: PathBuf,
    ffmpeg_dir: Option<PathBuf>,
}

static TOOLS: OnceLock<ToolPaths> = OnceLock::new();

fn on_path(name: &str, flag: &str) -> bool {
    let mut c = Command::new(name);
    c.arg(flag).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000);
    }
    c.status().map(|s| s.success()).unwrap_or(false)
}

fn resolve_tools(bin_dir: &Path) -> &'static ToolPaths {
    TOOLS.get_or_init(|| {
        let exe = if cfg!(windows) { ".exe" } else { "" };

        let ytdlp = if on_path("yt-dlp", "--version") {
            PathBuf::from("yt-dlp")
        } else {
            bin_dir.join(format!("yt-dlp{exe}"))
        };

        let ffmpeg_dir = if on_path("ffmpeg", "-version") {
            None
        } else {
            Some(bin_dir.to_path_buf())
        };

        ToolPaths { ytdlp, ffmpeg_dir }
    })
}

fn download_file(url: &str, dest: &Path) -> Result<(), String> {
    let client = reqwest::blocking::Client::builder()
        .user_agent("vivarium")
        .build()
        .map_err(|e| e.to_string())?;
    let mut resp = client
        .get(url)
        .send()
        .map_err(|e| format!("Download failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {} while downloading tool.", resp.status()));
    }
    let mut file = std::fs::File::create(dest).map_err(|e| e.to_string())?;
    std::io::copy(&mut resp, &mut file).map_err(|e| e.to_string())?;
    Ok(())
}

fn make_executable(_path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(_path) {
            let mut perms = meta.permissions();
            perms.set_mode(0o755);
            let _ = std::fs::set_permissions(_path, perms);
        }
    }
}

fn ensure_tools(bin_dir: &Path) -> Result<(), String> {
    let exe = if cfg!(windows) { ".exe" } else { "" };

    // 1. Ensure yt-dlp
    let ytdlp_dest = bin_dir.join(format!("yt-dlp{exe}"));
    if !on_path("yt-dlp", "--version") && !ytdlp_dest.exists() {
        let url = if cfg!(windows) {
            "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe"
        } else if cfg!(target_os = "macos") {
            "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos"
        } else {
            "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp"
        };
        download_file(url, &ytdlp_dest)?;
        make_executable(&ytdlp_dest);
    }

    // 2. Ensure ffmpeg (Windows auto-zip; Linux/macOS falls back to system package manager)
    let ffmpeg_dest = bin_dir.join(format!("ffmpeg{exe}"));
    if !on_path("ffmpeg", "-version") && !ffmpeg_dest.exists() {
        #[cfg(windows)]
        {
            let zip_path = bin_dir.join("ffmpeg.zip");
            let url = "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip";
            download_file(url, &zip_path)?;
            let file = std::fs::File::open(&zip_path).map_err(|e| e.to_string())?;
            let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
            for i in 0..archive.len() {
                let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
                if entry
                    .name()
                    .map_err(|e| e.to_string())?
                    .ends_with("/bin/ffmpeg.exe")
                {
                    let mut out =
                        std::fs::File::create(&ffmpeg_dest).map_err(|e| e.to_string())?;
                    std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
                    break;
                }
            }
            let _ = std::fs::remove_file(&zip_path);
        }
        #[cfg(not(windows))]
        {
            return Err(
                "ffmpeg not found on PATH. Please install ffmpeg via your package manager.".into(),
            );
        }
    }

    Ok(())
}

#[cfg(windows)]
fn clean_path() -> std::ffi::OsString {
    use std::env;
    use std::fs;
    use std::path::PathBuf;

    let Some(path_var) = env::var_os("PATH") else {
        return std::ffi::OsString::new();
    };

    let cleaned: Vec<PathBuf> = env::split_paths(&path_var)
        .filter_map(|p| {
            // Resolve junctions (like Scoop's `current`) to their real folder
            // and strip the \\?\ verbatim prefix that canonicalize adds on Windows.
            match fs::canonicalize(&p) {
                Ok(real) => {
                    let s = real.to_string_lossy();
                    let stripped = s.strip_prefix(r"\\?\").unwrap_or(&s);
                    Some(PathBuf::from(stripped))
                }
                // Drop entries Windows refuses to traverse (e.g. WinError 448)
                Err(_) => None,
            }
        })
        .collect();

    env::join_paths(cleaned).unwrap_or(path_var)
}

fn ytdlp(bin_dir: &Path) -> Command {
    let tools = resolve_tools(bin_dir);
    let mut c = Command::new(&tools.ytdlp);
    c.args([
        "--encoding",
        "utf-8",
        "--no-playlist",
        "-4",
        "--sleep-requests",
        "1",
        "--cookies-from-browser",
        "firefox",
    ]);
    if let Some(dir) = &tools.ffmpeg_dir {
        c.arg("--ffmpeg-location").arg(dir);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.env("PATH", clean_path());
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
        Err(err.trim().to_string())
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
    bin_dir: &Path,
    index: usize,
    total: usize,
    ch: &Channel<PressEvent>,
) -> Result<(), String> {
    let mut title = String::new();
    let mut artist = String::new();
    let mut file: Option<PathBuf> = None;
    let output_tpl = if total > 1 {
        format!(
            "%(album,playlist_title,title).100B/{:02} - %(title).150B [%(id)s].%(ext)s",
            index + 1
        )
    } else {
        "%(album,playlist_title,title).100B/%(title).150B [%(id)s].%(ext)s".to_string()
    };
    let mut cmd = ytdlp(bin_dir);
    cmd.args([
        "-f",
        "bestaudio/best",
        "-x",
        "--audio-format",
        "flac",
        "--audio-quality",
        "0",
    ])
    .args(["--embed-metadata", "--embed-thumbnail"])
    .args(["--write-thumbnail", "--convert-thumbnails", "jpg"])
    .args(["--no-simulate", "--progress", "--newline"])
    .args([
        "--progress-template",
        "download:PRG\t%(progress._percent_str)s\t%(progress._speed_str)s\t%(progress._total_bytes_str)s\t%(progress._eta_str)s",
    ])
    .args([
        "--print",
        "before_dl:META\t%(title)s\t%(artist,uploader|)s",
    ])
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
                let _ = ch.send(PressEvent::Meta {
                    index,
                    total,
                    title: title.clone(),
                    artist: artist.clone(),
                });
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
pub async fn press_start(
    app: AppHandle,
    url: String,
    on_event: Channel<PressEvent>,
) -> Result<PressResult, String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("Paste a full web link.".into());
    }
    let dir = app
        .path()
        .audio_dir()
        .map_err(|e| e.to_string())?
        .join("Vivarium");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("art");
    std::fs::create_dir_all(&cache_dir).map_err(|e| e.to_string())?;
    let bin_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("bin");
    std::fs::create_dir_all(&bin_dir).map_err(|e| e.to_string())?;
    let app_bg = app.clone();

    tauri::async_runtime::spawn_blocking(move || {
        ensure_tools(&bin_dir)?;
        let mut urls = Vec::new();
        let mut list = ytdlp(&bin_dir);
        list.args([
            "--flat-playlist",
            "--print",
            "%(webpage_url,url)s",
            "--",
            &url,
        ]);
        run(list, |l| {
            if l.starts_with("http") {
                urls.push(l.to_string())
            }
        })?;

        let total = urls.len();
        let mut failed = 0;
        let mut last_error = String::from("Nothing to download.");
        for (index, u) in urls.iter().enumerate() {
            if let Err(e) = download(u, &dir, &cache_dir, &bin_dir, index, total, &on_event) {
                failed += 1;
                last_error = e;
            }
        }
        if failed == total {
            return Err(last_error);
        }
        let _ = app_bg.emit("library-changed", ());
        let app_discog = app_bg.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(e) = crate::run_discography_pass(&app_discog).await {
                println!("[discog] post-press pass failed: {e}");
            }
        });
        Ok(PressResult {
            dir: dir.to_string_lossy().into_owned(),
            failed,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}
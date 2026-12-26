use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use std::path::PathBuf;
use std::sync::{mpsc, Mutex};

pub struct LibWatcher(pub Mutex<Option<RecommendedWatcher>>);

pub fn start(
    folders: Vec<PathBuf>,
    on_change: impl Fn() + Send + 'static,
) -> notify::Result<RecommendedWatcher> {
    let (tx, rx) = mpsc::channel();
    let mut watcher = notify::recommended_watcher(move |res| {
        let _ = tx.send(res);
    })?;

    for folder in folders {
        watcher.watch(&folder, RecursiveMode::Recursive)?;
    }

    std::thread::spawn(move || {
        while let Ok(res) = rx.recv() {
            if let Ok(_event) = res {
                on_change();
            }
        }
    });

    Ok(watcher)
}
# Vivarium

![Homescreen of Vivarium](https://github.com/justinnova0915/vivarium/blob/master/media/image.png)

A desktop music player for local files built around a record and vinyl-like experience instead of a traditional UI.

I wanted something for playing folders of music that felt a little more physical, like flipping through a crate and putting a disc on a deck—while keeping the rest of the interface interesting. It uses Tauri, React, TypeScript, and React Three Fiber, with a Rust backend handling folder scanning, tags, and cover art.

## Usage

### Loading Files
Point it at a folder and it loads `.mp3`, `.flac`, `.m4a`, `.wav`, `.ogg`, `.opus`, and `.aac` files recursively, grouping them by album (or by folder name when tags are missing).

### Interface
- Drag the spinning record to scrub or click it to play/pause. The tick ring around the platter marks track boundaries across the release and lets you drag to seek anywhere on it.
- 16-band spectrum meter, L/R phase scope, waveform trace, plus live RPM, sample rate, elapsed/remaining time, and peak dB.
- On the deck screen, the queue opens as a leaning crate of sleeves. Hovering stands a sleeve up so you can peek at it, scrolling steps through the stack, and clicking opens it in the inspect view (hitting Play from there pulls the disc out onto the platter). Includes shuffle upcoming, repeat (off / all / one), and clear upcoming.
### Library
- A horizontal shelf of albums with live search across albums, artists, and tracks, plus a flat queue rail underneath. Queuing an album from the library animates its sleeve from the rack into the rail.
- You can pull any sleeve out up close. Drag it to flip to the liner card on the back, scroll on long tracklists, or slide the vinyl out to inspect it.
### Metadata editing
Edit artist, title, and featuring info right from the deck (saved in `localStorage`). If cover art is missing or wrong, you can cycle online lookups or drag a `.jpg`, `.jpeg`, `.png`, or `.webp` onto the window to replace it.

## Controls

| Input | Action |
| --- | --- |
| `Space` | Play / Pause |
| `←` / `→` | Seek back / forward 5 seconds |
| `Shift` + `←` / `→` | Previous / Next track |
| `q` | Toggle queue crate |
| `l` | Toggle library view |
| `Esc` | Close inspect view |
| Drag record | Scrub playback |
| Drag tick ring | Seek across the current release |

## Running it

You need Node.js, Rust, and the usual Tauri system dependencies for your OS.

```bash
npm install
npm run tauri dev
```

There is a basic browser file picker fallback if the native loader isn't available, though folder scanning and dragging in cover art are built for Tauri.

## Where it's at

> This is still a personal work in progress. Expect lots of issues with lighting, edge cases in embedded tags, responsiveness, and just bug in general.

Most of the recent work has gone into getting the 3D sleeve transitions, depth clipping, and shadows to line up between the crate, library, and inspect views.

## Whats next
Upcoming feature and rough roadmap:
* Library Overhaul + Search / Filter / Sort
* Local Playback Stats & Listening History
* Link-Based yt-dlp Downloader
* Synced Lyrics (.lrc / Embedded)
* EQ / Audio DSP
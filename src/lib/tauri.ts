import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
const IS_LINUX = /Linux/i.test(navigator.userAgent) && !/Android/i.test(navigator.userAgent);

export type RawTrack = {
  path: string;
  file_name: string;
  folder: string;
  title: string | null;
  artist: string | null;
  album: string | null;
  album_locked?: boolean;
  art: string | null;
  bad_art: boolean;
  duration: number;
};

export const AUDIO_MIME: Record<string, string> = {
  mp3: "audio/mpeg", flac: "audio/flac", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg", opus: "audio/ogg", aac: "audio/aac",
};
export const imageMime = (p: string) => (/\.png$/i.test(p) ? "image/png" : /\.webp$/i.test(p) ? "image/webp" : "image/jpeg");

export const browserFiles = new Map<string, File>();

export const pickFolder = async () => (await open({ directory: true })) as string | null;
export const scan = (path: string) => invoke<RawTrack[]>("scan_folder", { path });
export const loadLibrary = () => invoke<RawTrack[]>("load_library");
export const addFolder = (path: string) => invoke<RawTrack[]>("add_folder", { path });
export const removeFolder = (path: string) => invoke<RawTrack[]>("remove_folder", { path });
export const fetchArt = (artist: string, title: string, album: string, attempt: number) =>
  invoke<{ path: string; index: number } | null>("fetch_art", { artist, title, album, attempt });
export const importArt = (src: string) => invoke<string>("import_art", { src });

export async function fileUrl(path: string, mime: string) {
  const f = browserFiles.get(path);
  if (f) return URL.createObjectURL(f);
  if (IS_LINUX && mime.startsWith("audio/")) return convertFileSrc(path);
  const buf = await invoke<ArrayBuffer>("read_file", { path });
  return URL.createObjectURL(new Blob([buf], { type: mime }));
}

export type AudioState = {
  playing: boolean;
  position: number;
  ended: boolean;
};

export const audioLoad = (path: string) => invoke<void>("audio_load", { path });
export const audioPlay = () => invoke<void>("audio_play");
export const audioPause = () => invoke<void>("audio_pause");
export const audioSeek = (secs: number) => invoke<void>("audio_seek", { secs });
export const audioStop = () => invoke<void>("audio_stop");
export const audioState = () => invoke<AudioState>("audio_state");

export type AudioAnalysis = {
  playing: boolean;
  position: number;
  duration: number;
  ended: boolean;
  level_l: number;
  level_r: number;
  wave_l: Float32Array;
  wave_r: Float32Array;
  scope: Float32Array;
  spectrum: Float32Array;
};

export const audioAnalysis = async (): Promise<AudioAnalysis> => {
  const buf = await invoke<ArrayBuffer>("audio_analysis");
  const f = new Float32Array(buf);
  return {
    playing: f[0] > 0.5,
    position: f[1],
    duration: f[2],
    ended: f[3] > 0.5,
    level_l: f[4],
    level_r: f[5],
    wave_l: f.subarray(6, 518),
    wave_r: f.subarray(518, 1030),
    scope: f.subarray(1030, 1270),
    spectrum: f.subarray(1270, 1286),
  };
};

export function resolveDiscography() {
  return invoke<RawTrack[]>("resolve_discography");
}

export function setTrackAlbum(path: string, album: string | null, lock = true) {
  return invoke<RawTrack[]>("set_track_album", { path, album, lock });
}
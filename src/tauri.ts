import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";

export type RawTrack = {
  path: string;
  file_name: string;
  folder: string;
  title: string | null;
  artist: string | null;
  album: string | null;
  art: string | null;
  bad_art: boolean;
  duration: number;
};

export const AUDIO_MIME: Record<string, string> = {
  mp3: "audio/mpeg", flac: "audio/flac", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg", opus: "audio/ogg", aac: "audio/aac",
};
export const imageMime = (p: string) => (/\.png$/i.test(p) ? "image/png" : /\.webp$/i.test(p) ? "image/webp" : "image/jpeg");

// files picked through the browser fallback live here, keyed by their fake path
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
  const buf = await invoke<ArrayBuffer>("read_file", { path });
  return URL.createObjectURL(new Blob([buf], { type: mime }));
}

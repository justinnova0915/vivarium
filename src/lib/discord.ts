import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";

interface DiscordTrackInfo {
  title: string;
  artist: string;
  album: string;
  durationSecs: number;
  elapsedSecs: number;
  isPlaying: boolean;
  scrubTick: number;
  artPath: string | null;
}

export function useDiscordPresence(track: DiscordTrackInfo | null) {
  useEffect(() => {
    if (!track) {
      invoke("discord_clear").catch(() => {});
      return;
    }

    invoke("discord_set_playing", {
      title: track.title,
      artist: track.artist || "Unknown Artist",
      album: track.album || "Vivarium",
      durationSecs: track.durationSecs,
      elapsedSecs: track.elapsedSecs,
      isPlaying: track.isPlaying,
      artPath: track.artPath,
    }).catch(() => {
      // Silently ignore if Discord isn't running
    });
  }, [
    track?.title,
    track?.artist,
    track?.album,
    track?.durationSecs,
    track?.isPlaying,
    track?.scrubTick,
    track?.artPath,
  ]);
}
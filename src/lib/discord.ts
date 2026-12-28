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
    }).catch(() => {
      // pen pen pen
    });
  }, [
    track?.title,
    track?.artist,
    track?.album,
    track?.durationSecs,
    track?.isPlaying,
    track?.scrubTick,
  ]);
}
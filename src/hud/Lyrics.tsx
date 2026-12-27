import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { AudioAnalysis } from "../lib/tauri";
import "./Lyrics.css";

export interface LyricLine {
  time_ms: number;
  text: string;
}

export interface LyricsResult {
  synced: boolean;
  lines: LyricLine[];
  source: string;
}

interface LyricsProps {
  audio: HTMLAudioElement;
  analysis?: React.MutableRefObject<AudioAnalysis | null>;
  active?: boolean;
  onSeek?: (secs: number) => void;
  path?: string;
  artist?: string;
  title?: string;
  album?: string;
  duration?: number;
}

function findActiveIndex(lines: LyricLine[], timeMs: number): number {
  let lo = 0;
  let hi = lines.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].time_ms <= timeMs) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

export default function Lyrics({
  audio,
  analysis,
  active = true,
  onSeek,
  path,
  artist = "",
  title = "",
  album = "",
  duration = 0,
}: LyricsProps) {
  const [data, setData] = useState<LyricsResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const [nudgeMs, setNudgeMs] = useState(0);
  const [hidden, setHidden] = useState(false);
  const [manualScroll, setManualScroll] = useState(false);
  const manualTimer = useRef<number>(0);

  const fetchLyrics = async (forceRefresh = false) => {
    if (!path) {
      setData(null);
      return;
    }
    setLoading(true);
    try {
      const res = await invoke<LyricsResult>("get_lyrics", {
        path,
        artist,
        title,
        album,
        duration,
        forceRefresh,
      });
      setData(res);
    } catch {
      setData({ synced: false, lines: [], source: "none" });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setActiveIdx(-1);
    setNudgeMs(0);
    setManualScroll(false);
    fetchLyrics(false);
  }, [path, artist, title, album, duration]);

  useEffect(() => {
    if (!data?.synced || !data.lines.length) {
      setActiveIdx(-1);
      return;
    }
    const syncOnce = () => {
      const posSec = analysis?.current ? analysis.current.position : audio.currentTime;
      const nowMs = posSec * 1000 + nudgeMs + 100;
      const nextIdx = findActiveIndex(data.lines, nowMs);
      setActiveIdx((prev) => (prev === nextIdx ? prev : nextIdx));
    };

    syncOnce();
    if (!active) return;

    let raf = 0;
    const tick = () => {
      syncOnce();
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [audio, analysis, active, data, nudgeMs]);

  useEffect(() => () => clearTimeout(manualTimer.current), []);

  const handleWheel = () => {
    setManualScroll(true);
    clearTimeout(manualTimer.current);
    manualTimer.current = window.setTimeout(() => setManualScroll(false), 3000);
  };

  const handleSeek = (timeMs: number) => {
    if (!Number.isFinite(timeMs)) return;
    const secs = Math.max(0, timeMs / 1000);
    if (onSeek) onSeek(secs);
    else audio.currentTime = secs;
  };

  const lines = data?.lines ?? [];

  const windowLines = useMemo(() => {
    if (!lines.length) return [];
    const anchor = activeIdx < 0 ? 0 : activeIdx;
    const start = Math.max(0, anchor - 1);
    const end = Math.min(lines.length, anchor + 4);
    return lines.slice(start, end).map((line, offset) => ({
      ...line,
      index: start + offset,
      distance: start + offset - activeIdx,
    }));
  }, [lines, activeIdx]);

  if (!path) return null;

  if (hidden) {
    return (
      <div className="lyrics-wrap lyrics-hidden">
        <button className="lyrics-ctrl" onClick={() => setHidden(false)}>
          Show lyrics
        </button>
      </div>
    );
  }

  return (
    <div className="lyrics-wrap" onWheel={handleWheel}>
      <div className="lyrics-tools">
        <button
          className="lyrics-ctrl"
          onClick={() => setNudgeMs((n) => n - 250)}
          title="Shift lyrics 250ms earlier"
        >
          -250ms
        </button>
        <button
          className="lyrics-ctrl"
          onClick={() => setNudgeMs((n) => n + 250)}
          title="Shift lyrics 250ms later"
        >
          +250ms
        </button>
        {nudgeMs !== 0 && (
          <span className="lyrics-offset">
            {nudgeMs > 0 ? `+${nudgeMs}` : nudgeMs}ms
          </span>
        )}
        <button
          className="lyrics-ctrl"
          onClick={() => fetchLyrics(true)}
          title="Re-fetch synced lyrics"
        >
          Refresh
        </button>
        <button
          className="lyrics-ctrl"
          onClick={() => setHidden(true)}
          title="Hide lyrics"
        >
          Hide
        </button>
        {!loading && data?.synced && data.source !== "none" && (
          <span className="lyrics-source">{data.source}</span>
        )}
      </div>

      {loading && <div className="lyrics-status">searching lyrics...</div>}

      {!loading && (!data?.synced || !lines.length) && (
        <div className="lyrics-status">no synced lyrics</div>
      )}

      {!loading && data?.synced && lines.length > 0 && (
        <div className={"lyrics-window" + (manualScroll ? " manual" : "")}>
          {windowLines.map((line) => {
            const isActive = line.index === activeIdx;
            const isPast = activeIdx >= 0 && line.index < activeIdx;
            const fade = Math.max(0.22, 1 - Math.abs(line.distance) * 0.28);
            return (
              <div
                key={`${line.index}:${line.time_ms}`}
                className={
                  "lyric-slot" +
                  (isActive ? " active" : "") +
                  (isPast ? " past" : "")
                }
                style={{ opacity: isActive ? 1 : fade }}
                onClick={() => handleSeek(line.time_ms)}
              >
                <span className="lyric-tick" aria-hidden="true" />
                <span className="lyric-mask">
                  <span className="lyric-text">
                    {line.text || "♪"}
                  </span>
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
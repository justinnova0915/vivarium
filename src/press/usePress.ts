import { Channel, invoke } from "@tauri-apps/api/core";
import { useCallback, useRef, useState } from "react";

export type PressedFile = { path: string; thumb: string | null; title: string; artist: string };

export type PressState = {
  stage: "idle" | "pressing" | "ready" | "error";
  url: string;
  title: string;
  artist: string;
  index: number;
  total: number;
  progress: number; // 0..1 across the whole job
  speed: string;
  size: string;
  eta: string;
  files: PressedFile[];
  dir: string;
  failed: number;
  error: string;
};

type PressEvent =
  | { kind: "meta"; index: number; total: number; title: string; artist: string }
  | { kind: "progress"; index: number; pct: number; speed: string; size: string; eta: string }
  | ({ kind: "file" } & PressedFile);

const IDLE: PressState = {
  stage: "idle", url: "", title: "", artist: "", index: 0, total: 1, progress: 0,
  speed: "", size: "", eta: "", files: [], dir: "", failed: 0, error: "",
};

/** Lives in App so a download carries on while other screens are showing. */
export function usePress() {
  const [state, setState] = useState<PressState>(IDLE);
  const busy = useRef(false);

  const start = useCallback(async (url: string) => {
    if (busy.current || !url.trim()) return;
    busy.current = true;
    setState({ ...IDLE, stage: "pressing", url: url.trim() });
    const onEvent = new Channel<PressEvent>();
    onEvent.onmessage = (e) =>
      setState((s) => {
        if (e.kind === "meta") return { ...s, index: e.index, total: e.total, title: e.title, artist: e.artist };
        if (e.kind === "progress") {
          const progress = Math.max(s.progress, (e.index + e.pct / 100) / s.total);
          return { ...s, progress, speed: e.speed, size: e.size, eta: e.eta };
        }
        const { kind: _kind, ...file } = e;
        return { ...s, files: [...s.files, file] };
      });
    try {
      const res = await invoke<{ dir: string; failed: number }>("press_start", { url: url.trim(), onEvent });
      setState((s) => ({ ...s, stage: "ready", progress: 1, dir: res.dir, failed: res.failed }));
    } catch (err) {
      setState((s) => ({ ...s, stage: "error", error: String(err) }));
    } finally {
      busy.current = false;
    }
  }, []);

  const reset = useCallback(() => setState(IDLE), []);
  return { state, start, reset };
}

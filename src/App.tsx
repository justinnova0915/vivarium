import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { listen } from "@tauri-apps/api/event";
import Scene, { platterRadius } from "./scene/Scene";
import type { Spin } from "./scene/Scene";
import QueueBin from "./queue/queue";
import type { DiscLaunch, ExtractRequest, OriginGetter, QueueSleeve, QueueTrack } from "./queue/queue";
import type { AlbumGroup, LibraryTrack, RepeatMode } from "./library/types";
import NewLibrary from "./library/Library";
import type { LibraryRelease } from "./library/types";
import "./library/Library.css";
import Inspect from "./inspect/Inspect";
import type { InspectItem, InspectOrigin, InspectPhase, InspectTrack } from "./inspect/Inspect";
import { Flap, FLAP_MAX } from "./components/Flap";
import { FlyingDisc } from "./components/FlyingDisc";
import type { Transfer } from "./components/FlyingDisc";
import Button from "./components/Button";
import { fmt, Instruments } from "./components/Instruments";
import type { AudioGraph } from "./components/Instruments";
import { prefersReducedMotion } from "./lib/media";
import { parseName } from "./lib/parse";
import Press from "./press/Press";
import { usePress } from "./press/usePress";
import type { PressState } from "./press/usePress";
import {
  addFolder,
  AUDIO_MIME,
  audioAnalysis,
  audioLoad,
  audioPause,
  audioPlay,
  audioSeek,
  audioStop,
  browserFiles,
  fetchArt,
  fileUrl,
  imageMime,
  importArt,
  loadLibrary,
  pickFolder,
  resolveDiscography,
  setTrackAlbum,
} from "./lib/tauri";
import type { AudioAnalysis, RawTrack } from "./lib/tauri";
import Lyrics from "./hud/Lyrics";
import { useDiscordPresence } from "./lib/discord";
import "./styles/App.css";

const IS_LINUX = /Linux/i.test(navigator.userAgent) && !/Android/i.test(navigator.userAgent);

type Track = LibraryTrack;
type Meta = { title?: string; artist?: string; feat?: string; art?: string; artIndex?: number };
type QueueItem =
  | { kind: "release"; id: string; name: string; tracks: Track[]; artKey: string }
  | { kind: "single"; id: string; name: string; tracks: [Track]; artKey: string };

type InspectedTarget =
  | { source: "library"; albumName: string; origin?: InspectOrigin }
  | { source: "queue"; id: string; origin?: InspectOrigin };

type ViewPhase =
  | "listen"
  | "exit-listen"
  | "blank-to-library"
  | "enter-library"
  | "library"
  | "exit-library"
  | "enter-listen"
  | "settle-listen";

const AUDIO = /\.(mp3|flac|m4a|wav|ogg|opus|aac)$/i;
const SECS_PER_REV = 6;
const FADE_MS = 100;
const LAND_FALLBACK_MS = 650;
const EXIT_LISTEN_MS = 850;
const BLANK_MS = 120;
const ENTER_LIBRARY_MS = 1100;
const EXIT_LIBRARY_MS = 600; // matches .library.out transform duration in App.css
const ENTER_LISTEN_MS = 850; // turntable settles into center first
const SETTLE_LISTEN_MS = 700; // HUD modules lock in sequentially after settling
const releaseId = (a: AlbumGroup) => `rel:${a.name}:${a.tracks[0]?.key ?? ""}`;

function toTracks(raws: RawTrack[]): Track[] {
  return raws.map((r, i) => {
    const p = parseName(r.title || r.file_name);
    const ext = (r.path.split(".").pop() || "").toLowerCase();
    return {
      id: `${i}:${r.path}`, key: r.path, path: r.path, mime: AUDIO_MIME[ext] ?? "audio/mpeg", folder: r.folder,
      title: p.title, artist: r.artist || p.artist, feat: p.feat, album: r.album || "", art: r.art,
      duration: r.duration || 0,
    };
  });
}

export default function App() {
  const [lib, setLib] = useState<Track[]>([]);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [idx, setIdx] = useState(0);
  const [trackIdx, setTrackIdx] = useState(0);
  const [nonce, setNonce] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [focused, setFocused] = useState(() => !document.hidden);
  const [view, setView] = useState<"listen" | "library">("listen");
  const [phase, setPhase] = useState<ViewPhase>("listen");
  const [tray, setTray] = useState(false);
  const [repeat, setRepeat] = useState<RepeatMode>("off");
  const [win, setWin] = useState({ w: innerWidth, h: innerHeight });
  const [meta, setMeta] = useState<Record<string, Meta>>(() => {
    try { return JSON.parse(localStorage.getItem("vivarium.meta") || "{}"); } catch { return {}; }
  });
  const [arts, setArts] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const [edit, setEdit] = useState<{ artist: string; title: string; feat: string } | null>(null);
  const [transfer, setTransfer] = useState<Transfer | null>(null);
  const [sceneHoldNull, setSceneHoldNull] = useState(false);
  const [pendingItemId, setPendingItemId] = useState<string | null>(null);
  const [instantSeatKey, setInstantSeatKey] = useState<string | null>(null);
  const [inspected, setInspected] = useState<InspectedTarget | null>(null);
  const [inspectPhase, setInspectPhase] = useState<InspectPhase>("closed");
  const [sourceHidden, setSourceHidden] = useState(false);
  const [exitHiddenKey, setExitHiddenKey] = useState<string | null>(null);
  const [extractReq, setExtractReq] = useState<ExtractRequest | null>(null);
  const [pressOpen, setPressOpen] = useState(false);
  const [scrubTick, setScrubTick] = useState(0);
  const libPausedForPress = pressOpen;
  const press = usePress();
  const pressOpenRef = useRef(false);
  pressOpenRef.current = pressOpen;

  const audio = useMemo(() => new Audio(), []);
  const analysisRef = useRef<AudioAnalysis | null>(null);
  const nativeState = useRef({ playing: false, position: 0, ended: false });
  const nativeEndedHandled = useRef(false);
  const nextRef = useRef<() => void>(() => {});
  const invalidateSceneRef = useRef<(() => void) | null>(null);

  const runDiscographyResolve = useCallback(() => {
    resolveDiscography()
      .then((updated) => {
        console.log("[ALBUM_MOVE] resolveDiscography returned:", updated.length);
        if (updated.length) setLib(toTracks(updated));
      })
      .catch((err) => console.error("[ALBUM_MOVE] discography resolve failed:", err));
  }, []);

  useEffect(() => {
    const update = () => setFocused(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => {
      document.removeEventListener("visibilitychange", update);
    };
  }, []);

  useEffect(() => {
    if (!IS_LINUX || !playing) return;
    let raf = 0;
    let timer = 0;
    let alive = true;
    let inFlight = false;

    const schedule = () => {
      if (!alive) return;
      if (focused) raf = requestAnimationFrame(poll);
      else timer = window.setTimeout(poll, 250);
    };

    const poll = () => {
      if (!alive) return;
      if (!inFlight) {
        inFlight = true;
        audioAnalysis()
          .then((st) => {
            if (!alive) return;
            analysisRef.current = st;
            nativeState.current = {
              playing: st.playing,
              position: st.position,
              ended: st.ended,
            };
            if (st.ended && !nativeEndedHandled.current) {
              nativeEndedHandled.current = true;
              nextRef.current();
            } else if (!st.ended) {
              nativeEndedHandled.current = false;
            }
          })
          .catch(() => {})
          .finally(() => {
            inFlight = false;
          });
      }
      schedule();
    };

    schedule();
    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      clearTimeout(timer);
    };
  }, [playing, focused]);

  const graph = useRef<AudioGraph | null>(null);
  const spin = useRef<Spin>({ angle: 0, speed: 0, scrubbing: false });
  const hudRef = useRef<HTMLDivElement>(null);
  const wantPlay = useRef(false);
  const seated = useRef(() => {});
  const fileIn = useRef<HTMLInputElement>(null);
  const rec = useRef<{ a: number; moved: number; was: boolean } | null>(null);
  const keys = useRef((_: KeyboardEvent) => {});
  const metaRef = useRef(meta);
  const artsRef = useRef<Record<string, string>>({});
  const triedOnline = useRef(new Set<string>());
  const busy = useRef(new Set<string>());
  const curUrl = useRef<string | null>(null);
  const seatToken = useRef(0);
  const curItemRef = useRef<QueueItem | undefined>(undefined);
  const curTrackRef = useRef<Track | undefined>(undefined);
  const queueRef = useRef<QueueItem[]>([]);
  const viewRef = useRef<"listen" | "library">(view);
  const inspectedRef = useRef<InspectedTarget | null>(null);
  const trayOriginGetterRef = useRef<OriginGetter | null>(null);
  const albumOriginGetterRef = useRef<((key: string) => InspectOrigin | null) | null>(null);
  const pendingTrackIdxRef = useRef<number>(0);
  const pendingSeekSecRef = useRef<number | null>(null);
  const transferRef = useRef<Transfer | null>(null);
  const transferSeq = useRef(0);
  const extractSeqRef = useRef(0);
  const landFallbackTimer = useRef(0);
  const fadeRemoveTimer = useRef(0);
  const phaseTimer = useRef(0);
  const finishFadeRef = useRef(() => {});

  const curItem = queue[idx];
  const safeTrackIdx = curItem ? Math.max(0, Math.min(curItem.tracks.length - 1, trackIdx)) : 0;
  const cur = curItem?.tracks[safeTrackIdx];
  curItemRef.current = curItem;
  curTrackRef.current = cur;
  queueRef.current = queue;
  viewRef.current = view;
  inspectedRef.current = inspected;
  transferRef.current = transfer;

  const R = platterRadius(win.w, win.h);
  const scale = Math.max(0.9, Math.min(1.7, Math.min(win.w, win.h) / 820));
  const bgPaused = inspectPhase === "idle";

  const goToView = useCallback((target: "listen" | "library") => {
    clearTimeout(phaseTimer.current);
    if (prefersReducedMotion()) {
      if (target === "library") {
        setSourceHidden(false);
        setExitHiddenKey(null);
      }
      setView(target);
      setPhase(target);
      return;
    }
    if (target === "library" && viewRef.current === "listen") {
      setSourceHidden(false);
      setExitHiddenKey(null);
      setPhase("exit-listen");
      phaseTimer.current = window.setTimeout(() => {
        setPhase("blank-to-library");
        setView("library");
        phaseTimer.current = window.setTimeout(() => {
          setPhase("enter-library");
          phaseTimer.current = window.setTimeout(() => {
            setPhase("library");
          }, ENTER_LIBRARY_MS);
        }, BLANK_MS);
      }, EXIT_LISTEN_MS);
    } else if (target === "listen" && viewRef.current === "library") {
      setPhase("exit-library");
      setView("listen");
      phaseTimer.current = window.setTimeout(() => {
        setPhase("enter-listen");
        phaseTimer.current = window.setTimeout(() => {
          setSceneHoldNull(false);
          setPhase("settle-listen");
          phaseTimer.current = window.setTimeout(() => {
            setPhase("listen");
          }, SETTLE_LISTEN_MS);
        }, ENTER_LISTEN_MS);
      }, EXIT_LIBRARY_MS);
    } else {
      setPhase(target);
    }
  }, []);

  const info = (t: Track) => {
    const m = metaRef.current[t.key] || {};
    return { title: m.title ?? t.title, artist: m.artist ?? t.artist, feat: m.feat ?? t.feat };
  };
  const ci = cur ? info(cur) : null;
  const activeArtPath = curItem?.tracks[0]
    ? meta[curItem.tracks[0].key]?.art ?? curItem.tracks[0].art ?? null
    : null;

  useDiscordPresence(
    cur && ci
      ? {
          title: ci.title,
          artist: [ci.artist, ci.feat && `feat. ${ci.feat}`].filter(Boolean).join(" "),
          album: curItem?.name || cur.album || "Vivarium",
          durationSecs: IS_LINUX ? cur.duration || 0 : audio.duration || cur.duration || 0,
          elapsedSecs: IS_LINUX ? nativeState.current.position : audio.currentTime || 0,
          isPlaying: playing,
          scrubTick,
          artPath: activeArtPath,
        }
      : null
  );
  const liveFrac = IS_LINUX
    ? cur?.duration
      ? Math.min(1, nativeState.current.position / cur.duration)
      : 0
    : audio.duration
      ? Math.min(1, audio.currentTime / audio.duration)
      : 0;

  const { bandFracs, trackStartFrac, trackSpanFrac, releaseTotalDur } = useMemo(() => {
    if (!curItem) return { bandFracs: [] as number[], trackStartFrac: 0, trackSpanFrac: 1, releaseTotalDur: 0 };
    const durs = curItem.tracks.map((t) => Math.max(1, t.duration || 1));
    const total = durs.reduce((a, b) => a + b, 0);
    const fracs: number[] = [];
    let acc = 0;
    let startF = 0;
    let spanF = 1;
    for (let i = 0; i < durs.length; i++) {
      if (i === safeTrackIdx) {
        startF = acc / total;
        spanF = durs[i] / total;
      }
      acc += durs[i];
      if (i < durs.length - 1) fracs.push(acc / total);
    }
    return { bandFracs: fracs, trackStartFrac: startF, trackSpanFrac: spanF, releaseTotalDur: total };
  }, [curItem, safeTrackIdx]);

  useEffect(() => {
    const f = () => setWin({ w: innerWidth, h: innerHeight });
    addEventListener("resize", f);
    return () => removeEventListener("resize", f);
  }, []);
  useEffect(() => {
    metaRef.current = meta;
    try { localStorage.setItem("vivarium.meta", JSON.stringify(meta)); } catch {}
  }, [meta]);
  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(""), 4000);
    return () => clearTimeout(t);
  }, [note]);
  useEffect(() => () => {
    clearTimeout(landFallbackTimer.current);
    clearTimeout(fadeRemoveTimer.current);
    clearTimeout(phaseTimer.current);
    if (IS_LINUX) void audioStop();
  }, []);

  useEffect(() => {
    loadLibrary()
      .then((raws) => {
        if (raws.length) {
          ingest(raws, false);
          runDiscographyResolve();
        }
      })
      .catch(() => {});
  }, [runDiscographyResolve]);

  useEffect(() => {
    let dead = false;
    let unChanged: (() => void) | undefined;
    let unDiscog: (() => void) | undefined;

    const refresh = (evName: string) => {
      console.log("[ALBUM_MOVE] event fired:", evName, "inspected:", inspectedRef.current?.source === "library" ? inspectedRef.current.albumName : null);
      loadLibrary()
        .then((raws) => {
          console.log("[ALBUM_MOVE] event loadLibrary -> tracks:", raws.length);
          if (!dead) setLib(toTracks(raws));
        })
        .catch((err) => console.error("[ALBUM_MOVE] event loadLibrary failed:", err));
    };

    listen("library-changed", () => refresh("library-changed"))
      .then((u) => {
        if (dead) u();
        else unChanged = u;
      })
      .catch(() => {});

    listen("discography-updated", () => refresh("discography-updated"))
      .then((u) => {
        if (dead) u();
        else unDiscog = u;
      })
      .catch(() => {});

    return () => {
      dead = true;
      unChanged?.();
      unDiscog?.();
    };
  }, []);

  const loadAudioFile = async (t: Track, seekSec: number | null = null) => {
    const token = ++seatToken.current;
    try {
      if (IS_LINUX) {
        nativeEndedHandled.current = false;
        nativeState.current = { playing: wantPlay.current, position: seekSec ?? 0, ended: false };
        if (analysisRef.current) {
          analysisRef.current.playing = wantPlay.current;
          analysisRef.current.position = seekSec ?? 0;
          analysisRef.current.ended = false;
        }
        await audioLoad(t.path);
        if (token !== seatToken.current) return;
        if (seekSec !== null && seekSec > 0) await audioSeek(seekSec);
        if (!wantPlay.current) await audioPause();
        return;
      }
      const url = await fileUrl(t.path, t.mime);
      if (token !== seatToken.current) return URL.revokeObjectURL(url);
      if (curUrl.current) URL.revokeObjectURL(curUrl.current);
      curUrl.current = url;
      audio.src = url;
      if (seekSec !== null && seekSec > 0) {
        const apply = () => {
          audio.currentTime = seekSec;
          audio.removeEventListener("loadedmetadata", apply);
        };
        if (audio.readyState >= 1) audio.currentTime = seekSec;
        else audio.addEventListener("loadedmetadata", apply);
      }
      if (wantPlay.current) audio.play().catch(() => {});
    } catch {
      setNote("Couldn't read that file.");
    }
  };

  const cancelTransfer = () => {
    transferSeq.current++;
    clearTimeout(landFallbackTimer.current);
    clearTimeout(fadeRemoveTimer.current);
    setSceneHoldNull(false);
    setPendingItemId(null);
    setInstantSeatKey(null);
    setTransfer(null);
  };

  const triggerFadeOut = (id: number) => {
    clearTimeout(landFallbackTimer.current);
    setTransfer((curTr) => {
      if (!curTr || curTr.id !== id || curTr.phase === "fade") return curTr;
      clearTimeout(fadeRemoveTimer.current);
      fadeRemoveTimer.current = window.setTimeout(() => {
        setTransfer((t2) => (t2 && t2.id === id ? null : t2));
        setInstantSeatKey(null);
      }, FADE_MS + 30);
      return { ...curTr, phase: "fade" };
    });
  };

  finishFadeRef.current = () => {
    const tr = transferRef.current;
    if (tr) triggerFadeOut(tr.id);
  };

  const handleExtractStart = (i: number, tIdx = 0) => {
    const it = queueRef.current[i];
    if (!it) return;
    clearTimeout(landFallbackTimer.current);
    clearTimeout(fadeRemoveTimer.current);
    ensureGraph();
    wantPlay.current = true;
    if (IS_LINUX) void audioPause();
    else audio.pause();
    setPlaying(true);
    pendingTrackIdxRef.current = tIdx;
    setInstantSeatKey(null);
    setPendingItemId(it.id);
    setSceneHoldNull(true);
    if (it.tracks[0]) ensureArt(it.tracks[0], true);
  };

  const handleDiscLaunch = (i: number, origin: DiscLaunch) => {
    const it = queueRef.current[i];
    if (!it || it.id !== origin.trackId) {
      setSceneHoldNull(false);
      setPendingItemId(null);
      return;
    }
    const id = ++transferSeq.current;
    clearTimeout(landFallbackTimer.current);
    clearTimeout(fadeRemoveTimer.current);
    setTransfer({
      id,
      itemId: it.id,
      trackIdx: pendingTrackIdxRef.current,
      artKey: it.artKey,
      origin,
      title: it.name,
      artist: it.tracks[0] ? info(it.tracks[0]).artist : "",
      targetX: win.w / 2,
      targetY: win.h / 2,
      targetSize: R * 1.8,
      phase: "fly",
    });
  };

  const handleDiscLand = (id: number, itemId: string, nextTrackIdx: number) => {
    if (transferRef.current?.id !== id) return;
    const nextIdx = queueRef.current.findIndex((it) => it.id === itemId);
    if (nextIdx >= 0) {
      setInstantSeatKey(itemId + ":" + nonce);
      setPendingItemId(null);
      setSceneHoldNull(false);
      setIdx(nextIdx);
      setTrackIdx(Math.max(0, Math.min(queueRef.current[nextIdx].tracks.length - 1, nextTrackIdx)));
      setPlaying(true);
    } else {
      setPendingItemId(null);
      setSceneHoldNull(false);
      triggerFadeOut(id);
      return;
    }
    clearTimeout(landFallbackTimer.current);
    landFallbackTimer.current = window.setTimeout(() => triggerFadeOut(id), LAND_FALLBACK_MS);
  };

  const ensureGraph = () => {
    if (IS_LINUX) return;
    if (graph.current) {
      if (graph.current.ctx.state === "suspended") graph.current.ctx.resume();
      return;
    }
    const ctx = new AudioContext();
    const src = ctx.createMediaElementSource(audio);
    const an = ctx.createAnalyser();
    an.fftSize = 2048;
    an.smoothingTimeConstant = 0.7;

    const split = ctx.createChannelSplitter(2);
    const anL = ctx.createAnalyser();
    const anR = ctx.createAnalyser();
    anL.fftSize = 512;
    anR.fftSize = 512;

    src.connect(an);
    an.connect(ctx.destination);
    src.connect(split);
    split.connect(anL, 0);
    split.connect(anR, 1);

    graph.current = { ctx, an, anL, anR };
  };
  const play = () => {
    ensureGraph();
    wantPlay.current = true;
    if (IS_LINUX) void audioPlay();
    else if (audio.src) audio.play().catch(() => {});
    setPlaying(true);
  };
  const pause = () => {
    wantPlay.current = false;
    if (IS_LINUX) void audioPause();
    else audio.pause();
    setPlaying(false);
  };
  const toggle = () => cur && (playing ? pause() : play());

  const next = () => {
    cancelTransfer();
    if (!curItem) return;
    if (repeat === "one" && cur) {
      if (IS_LINUX) {
        nativeEndedHandled.current = false;
        nativeState.current.position = 0;
        if (analysisRef.current) analysisRef.current.position = 0;
        void audioSeek(0);
        void audioPlay();
      } else {
        audio.currentTime = 0;
        audio.play().catch(() => {});
      }
      return;
    }
    if (safeTrackIdx < curItem.tracks.length - 1) {
      const nt = safeTrackIdx + 1;
      setTrackIdx(nt);
      wantPlay.current = true;
      setPlaying(true);
      loadAudioFile(curItem.tracks[nt]);
      return;
    }
    if (idx < queue.length - 1) {
      setIdx(idx + 1);
      setTrackIdx(0);
    } else if (repeat === "all" && queue.length) {
      setIdx(0);
      setTrackIdx(0);
    } else {
      pause();
      if (IS_LINUX) {
        nativeState.current.position = 0;
        if (analysisRef.current) analysisRef.current.position = 0;
        void audioSeek(0);
      } else {
        audio.currentTime = 0;
      }
    }
  };
  nextRef.current = next;

  const prev = () => {
    cancelTransfer();
    if (!curItem) return;
    const curPos = IS_LINUX ? nativeState.current.position : audio.currentTime;
    if (curPos > 3) {
      if (IS_LINUX) {
        nativeState.current.position = 0;
        if (analysisRef.current) analysisRef.current.position = 0;
        void audioSeek(0);
      } else {
        audio.currentTime = 0;
      }
      setScrubTick((n) => n + 1);
      return;
    }
    if (safeTrackIdx > 0) {
      const pt = safeTrackIdx - 1;
      setTrackIdx(pt);
      wantPlay.current = true;
      setPlaying(true);
      loadAudioFile(curItem.tracks[pt]);
      return;
    }
    if (idx > 0) {
      const prevItem = queue[idx - 1];
      setIdx(idx - 1);
      setTrackIdx(Math.max(0, prevItem.tracks.length - 1));
    } else {
      if (IS_LINUX) {
        nativeState.current.position = 0;
        if (analysisRef.current) analysisRef.current.position = 0;
        void audioSeek(0);
      } else {
        audio.currentTime = 0;
      }
      setScrubTick((n) => n + 1);
    }
  };

  const handleSeekReleaseFrac = (frac: number) => {
    if (!curItem || !curItem.tracks.length) return;
    const durs = curItem.tracks.map((t) => Math.max(1, t.duration || 1));
    const total = durs.reduce((a, b) => a + b, 0);
    let targetSec = frac * total;
    for (let i = 0; i < curItem.tracks.length; i++) {
      if (targetSec <= durs[i] || i === curItem.tracks.length - 1) {
        const clamped = Math.max(0, Math.min(durs[i], targetSec));
        if (i === safeTrackIdx) {
          if (IS_LINUX) {
            nativeState.current.position = clamped;
            if (analysisRef.current) analysisRef.current.position = clamped;
            void audioSeek(clamped);
          } else if (audio.duration) {
            audio.currentTime = Math.min(audio.duration, clamped);
          }
          setScrubTick((n) => n + 1);
        } else {
          setTrackIdx(i);
          pendingSeekSecRef.current = clamped;
          wantPlay.current = true;
          setPlaying(true);
          loadAudioFile(curItem.tracks[i], clamped);
        }
        return;
      }
      targetSec -= durs[i];
    }
  };

  seated.current = async () => {
    finishFadeRef.current();
    const t = curTrackRef.current;
    if (!t) return;
    const seek = pendingSeekSecRef.current;
    pendingSeekSecRef.current = null;
    await loadAudioFile(t, seek);
  };

  useEffect(() => {
    if (IS_LINUX) void audioPause();
    else audio.pause();
  }, [curItem?.id, nonce, audio]);
  useEffect(() => {
    if (!IS_LINUX) audio.onended = () => next();
  });

  const setArt = (key: string, url: string) => {
    artsRef.current = { ...artsRef.current, [key]: url };
    setArts(artsRef.current);
  };
  const saveMeta = (key: string, patch: Meta) => {
    metaRef.current = { ...metaRef.current, [key]: { ...metaRef.current[key], ...patch } };
    setMeta(metaRef.current);
  };
  const ensureArt = async (t: Track, online: boolean) => {
    if (artsRef.current[t.key] || busy.current.has(t.key)) return;
    busy.current.add(t.key);
    try {
      let p = metaRef.current[t.key]?.art ?? t.art ?? null;
      if (!p && online && !triedOnline.current.has(t.key)) {
        triedOnline.current.add(t.key);
        const i = info(t);
        const f = await fetchArt(i.artist, i.title, t.album, 0);
        p = f?.path ?? null;
      }
      if (p) setArt(t.key, await fileUrl(p, imageMime(p)));
    } catch {} finally {
      busy.current.delete(t.key);
    }
  };
  const forget = (key: string) => {
    const { [key]: _gone, ...rest } = artsRef.current;
    artsRef.current = rest;
    setArts(rest);
  };
  const retryArt = async () => {
    const t = curItem?.tracks[0];
    if (!t) return;
    const i = info(t);
    const start = (metaRef.current[t.key]?.artIndex ?? -1) + 1;
    try {
      const f = await fetchArt(i.artist, i.title, t.album, start);
      if (!f) return setNote("No other art found.");
      saveMeta(t.key, { art: f.path, artIndex: f.index });
      forget(t.key);
      await ensureArt(t, false);
    } catch { setNote("Art lookup failed. Check your connection."); }
  };
  useEffect(() => {
    if (curItem?.tracks[0]) ensureArt(curItem.tracks[0], true);
  }, [curItem?.artKey]);

  useEffect(() => {
    let un: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent(async (e) => {
        if (e.payload.type !== "drop") return;
        const p = e.payload.paths.find((x) => /\.(jpe?g|png|webp)$/i.test(x));
        const c = curItemRef.current?.tracks[0];
        if (!p || !c) return;
        try {
          saveMeta(c.key, { art: await importArt(p) });
          forget(c.key);
          await ensureArt(c, false);
          setNote("Art set.");
        } catch { setNote("Couldn't use that image."); }
      })
      .then((u) => (un = u))
      .catch(() => {});
    return () => un?.();
  }, []);

  const albums = useMemo<AlbumGroup[]>(() => {
    const m = new Map<string, Track[]>();
    lib.forEach((t) => {
      const k = t.album || t.folder || "Loose tracks";
      const a = m.get(k) || [];
      a.push(t);
      m.set(k, a);
    });
    return [...m].map(([name, tracks]) => ({ name, tracks }));
  }, [lib]);

  const libraryReleases = useMemo<LibraryRelease[]>(() => {
    return albums.map((a) => {
      const first = a.tracks[0];
      const artKey = a.tracks.find((t) => arts[t.key])?.key ?? first?.key ?? "";
      return {
        key: a.name,
        title: a.name,
        artist: first ? info(first).artist : "Unknown artist",
        coverUrl: artKey ? arts[artKey] ?? undefined : undefined,
        trackCount: a.tracks.length,
      };
    });
  }, [albums, arts, meta]);

  useEffect(() => {
    if (view !== "library") return;
    let dead = false;
    (async () => {
      const localJobs: Promise<void>[] = [];
      const needOnline: Track[] = [];
      for (const a of albums) {
        const t = a.tracks[0];
        if (!t || artsRef.current[t.key]) continue;
        const p = metaRef.current[t.key]?.art ?? t.art ?? null;
        if (p) {
          localJobs.push(ensureArt(t, false));
        } else if (!triedOnline.current.has(t.key)) {
          needOnline.push(t);
        }
      }
      await Promise.all(localJobs);

      for (const t of needOnline) {
        if (dead) return;
        await ensureArt(t, true);
        await new Promise((r) => setTimeout(r, 300));
      }
    })();
    return () => { dead = true; };
  }, [view, lib]);

  const makeReleaseItem = (a: AlbumGroup): QueueItem => ({
    kind: "release",
    id: releaseId(a),
    name: a.name,
    tracks: a.tracks,
    artKey: a.tracks[0]?.key ?? "",
  });

  const startAlbum = (a: AlbumGroup, startTrackIdx = 0) => {
    cancelTransfer();
    ensureGraph();
    wantPlay.current = true;
    if (IS_LINUX) void audioPause();
    else audio.pause();
    const item = makeReleaseItem(a);
    queueRef.current = [item];
    setQueue([item]);
    setIdx(0);
    setTrackIdx(Math.max(0, Math.min(a.tracks.length - 1, startTrackIdx)));
    setNonce((n) => n + 1);
    setPlaying(true);
    if (viewRef.current === "library") setSceneHoldNull(true);
    goToView("listen");
  };

  const ingest = (raws: RawTrack[], autoPlay = true) => {
    const tracks = toTracks(raws);
    if (!tracks.length) {
      if (autoPlay) setNote("No audio files found in that folder.");
      return;
    }
    triedOnline.current.clear();
    artsRef.current = {};
    setArts({});
    setSourceHidden(false);
    setExitHiddenKey(null);
    setInspected(null);
    setInspectPhase("closed");
    setLib(tracks);

    if (autoPlay) {
      const groups = new Map<string, Track[]>();
      tracks.forEach((t) => {
        const k = t.album || t.folder || "Loose tracks";
        const arr = groups.get(k) || [];
        arr.push(t);
        groups.set(k, arr);
      });
      const firstEntry = [...groups][0];
      if (firstEntry) startAlbum({ name: firstEntry[0], tracks: firstEntry[1] });
    }
  };
  const loadFolder = async () => {
    try {
      const dir = await pickFolder();
      if (!dir) return;
      ingest(await addFolder(dir), true);
      runDiscographyResolve();
    } catch (err) {
      console.error("Native loader error:", err);
      setNote(`Native loader failed: ${String(err)}`);
    }
  };
  const loadViaInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const rel = (f: File) => (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
    const files = Array.from(e.target.files ?? []).filter((f) => AUDIO.test(f.name));
    const raws: RawTrack[] = files.map((f) => {
      const parts = rel(f).split("/");
      browserFiles.set(rel(f), f);
      return {
        path: rel(f), file_name: f.name.replace(AUDIO, ""), folder: parts[parts.length - 2] ?? "",
        title: null, artist: null, album: null, art: null, bad_art: false, duration: 0,
      };
    });
    e.target.value = "";
    ingest(raws);
  };

  const filePressed = async (done: PressState) => {
    const artTask = Promise.allSettled(
      done.files
        .filter((f) => f.thumb)
        .map(async (f) => {
          saveMeta(f.path, { art: await importArt(f.thumb!) });
        })
    );

    try {
      const updated = await addFolder(done.dir);
      setLib(toTracks(updated));
      runDiscographyResolve();
    } catch (err) {
      setNote(`Saved, but the library didn't refresh: ${String(err)}`);
    }

    const results = await artTask;
    if (results.some((r) => r.status === "rejected")) {
      setNote("Saved, but couldn't set the cover art.");
    }
  };

  const reorder = (from: number, to: number) => {
    const qs = queueRef.current;
    if (from === to || to < 0 || to >= qs.length) return;
    const id = qs[idx]?.id;
    const a = [...qs];
    const [item] = a.splice(from, 1);
    a.splice(to, 0, item);
    queueRef.current = a;
    setQueue(a);
    setIdx(Math.max(0, a.findIndex((t) => t.id === id)));
  };
  const removeAt = (i: number) => {
    const qs = queueRef.current;
    if (transferRef.current?.itemId === qs[i]?.id || pendingItemId === qs[i]?.id) cancelTransfer();
    const nextQ = qs.filter((_, k) => k !== i);
    queueRef.current = nextQ;
    setQueue(nextQ);
    if (i < idx) setIdx(idx - 1);
    else if (i === idx) setTrackIdx(0);
  };
  const jump = (i: number, nextTrackIdx?: number) => {
    cancelTransfer();
    ensureGraph();
    wantPlay.current = true;
    setPlaying(true);
    const it = queueRef.current[i];
    if (!it) return;
    const tIdx = nextTrackIdx !== undefined ? Math.max(0, Math.min(it.tracks.length - 1, nextTrackIdx)) : 0;
    if (i === idx) {
      if (tIdx === safeTrackIdx) {
        if (IS_LINUX) void audioPlay();
        else audio.play().catch(() => {});
      } else {
        setTrackIdx(tIdx);
        loadAudioFile(it.tracks[tIdx]);
      }
    } else {
      setIdx(i);
      setTrackIdx(tIdx);
    }
  };
  const addAlbum = (a: AlbumGroup): string[] => {
    const qs = queueRef.current;
    const item = makeReleaseItem(a);
    if (qs.some((x) => x.id === item.id)) {
      setNote("Already in queue.");
      return [];
    }
    const nextQ = [...qs, item];
    queueRef.current = nextQ;
    setQueue(nextQ);
    setNote(`Queued ${a.name}.`);
    return [item.id];
  };
  const playAlbumNext = (a: AlbumGroup): string[] => {
    const qs = queueRef.current;
    const item = makeReleaseItem(a);
    if (qs.some((x) => x.id === item.id)) {
      setNote("Already in queue.");
      return [];
    }
    const nextQ = !qs.length ? [item] : [...qs.slice(0, idx + 1), item, ...qs.slice(idx + 1)];
    queueRef.current = nextQ;
    setQueue(nextQ);
    setNote(`Playing next: ${a.name}.`);
    return [item.id];
  };
  const queueSingle = (tr: QueueTrack | InspectTrack, artKey: string, mode: "end" | "next" = "end") => {
    const fullTrack = lib.find((t) => t.id === tr.id);
    if (!fullTrack) return;
    const singleItem: QueueItem = {
      kind: "single",
      id: `cut:${fullTrack.id}:${Date.now()}`,
      name: info(fullTrack).title,
      tracks: [fullTrack],
      artKey,
    };
    const qs = queueRef.current;
    const nextQ = mode === "next" && qs.length
      ? [...qs.slice(0, idx + 1), singleItem, ...qs.slice(idx + 1)]
      : [...qs, singleItem];
    queueRef.current = nextQ;
    setQueue(nextQ);
    setNote(mode === "next" ? `Playing next: ${singleItem.name}.` : `Queued cut: ${singleItem.name}.`);
  };
  const shuffleUpcoming = () => {
    const qs = queueRef.current;
    if (qs.length - (idx + 1) <= 1) return;
    const head = qs.slice(0, idx + 1);
    const tail = [...qs.slice(idx + 1)];
    for (let i = tail.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [tail[i], tail[j]] = [tail[j], tail[i]];
    }
    const nextQ = [...head, ...tail];
    queueRef.current = nextQ;
    setQueue(nextQ);
    setNote("Upcoming shuffled.");
  };
  const clearUpcoming = () => {
    if (!curItem) return;
    cancelTransfer();
    queueRef.current = [curItem];
    setQueue([curItem]);
    setIdx(0);
    setNote("Cleared upcoming releases.");
  };
  const cycleRepeat = () => setRepeat((r) => (r === "off" ? "all" : r === "all" ? "one" : "off"));

  const openInspectAlbum = (a: AlbumGroup, origin?: InspectOrigin) => {
    if (a.tracks[0]) ensureArt(a.tracks[0], true);
    setInspected({ source: "library", albumName: a.name, origin });
  };
  const openInspectQueue = (i: number, origin?: InspectOrigin) => {
    const it = queueRef.current[i];
    if (!it) return;
    if (it.tracks[0]) ensureArt(it.tracks[0], true);
    setInspected({ source: "queue", id: it.id, origin });
  };

  const handleInspectPhaseChange = useCallback((phase: InspectPhase) => setInspectPhase(phase), []);
  const handleInspectSourceHidden = useCallback((hidden: boolean) => setSourceHidden(hidden), []);
  const handleInspectClose = useCallback(() => {
    setSourceHidden(false);
    setInspected(null);
    setInspectPhase("closed");
  }, []);

  const getInspectOrigin = useCallback((): InspectOrigin | null => {
    const target = inspectedRef.current;
    if (!target) return null;
    if (target.source === "library") {
      return albumOriginGetterRef.current?.(target.albumName) ?? target.origin ?? null;
    }
    return trayOriginGetterRef.current?.(target.id) ?? target.origin ?? null;
  }, []);

  const inspectedAlbum = useMemo(
    () => (inspected?.source === "library" ? albums.find((a) => a.name === inspected.albumName) ?? null : null),
    [inspected, albums]
  );
  const inspectedQueueIdx = useMemo(
    () => (inspected?.source === "queue" ? queue.findIndex((x) => x.id === inspected.id) : -1),
    [inspected, queue]
  );
  const inspectedQueueItem = inspectedQueueIdx >= 0 ? queue[inspectedQueueIdx] : null;

  const inspectItem = useMemo<InspectItem | null>(() => {
    if (!inspected) return null;
    if (inspected.source === "library") {
      if (!inspectedAlbum) return null;
      const artKey = inspectedAlbum.tracks.find((t) => arts[t.key])?.key ?? inspectedAlbum.tracks[0]?.key ?? "";
      const relId = releaseId(inspectedAlbum);
      return {
        source: "library",
        title: inspectedAlbum.name,
        artist: inspectedAlbum.tracks[0] ? info(inspectedAlbum.tracks[0]).artist : "",
        kind: inspectedAlbum.tracks.length === 1 ? "single" : "release",
        duration: inspectedAlbum.tracks.reduce((sum, t) => sum + (t.duration || 0), 0),
        art: artKey ? arts[artKey] ?? null : null,
        tracks: inspectedAlbum.tracks.map((t) => {
          const ti = info(t);
          return { id: t.id, key: t.key, title: ti.title, artist: ti.artist, duration: t.duration };
        }),
        isCurrent: curItem?.id === relId,
        activeTrackIdx: curItem?.id === relId ? safeTrackIdx : undefined,
        inQueue: queue.some((x) => x.id === relId),
      };
    }
    if (!inspectedQueueItem) return null;
    const artKey = arts[inspectedQueueItem.artKey]
      ? inspectedQueueItem.artKey
      : inspectedQueueItem.tracks.find((t) => arts[t.key])?.key ?? inspectedQueueItem.artKey;
    return {
      source: "queue",
      title: inspectedQueueItem.name,
      artist: inspectedQueueItem.tracks[0] ? info(inspectedQueueItem.tracks[0]).artist : "",
      kind: inspectedQueueItem.kind,
      duration: inspectedQueueItem.tracks.reduce((sum, t) => sum + (t.duration || 0), 0),
      art: artKey ? arts[artKey] ?? null : null,
      tracks: inspectedQueueItem.tracks.map((t) => {
        const ti = info(t);
        return { id: t.id, key: t.key, title: ti.title, artist: ti.artist, duration: t.duration };
      }),
      isCurrent: inspectedQueueIdx === idx,
      activeTrackIdx: inspectedQueueIdx === idx ? safeTrackIdx : undefined,
      inQueue: true,
    };
  }, [inspected, inspectedAlbum, inspectedQueueItem, inspectedQueueIdx, queue, idx, safeTrackIdx, curItem?.id, arts, meta]);

  const handleInspectSaveAlbum = async (album: string | null, lock: boolean, trackPaths: string[]) => {
    console.log("[ALBUM_MOVE] start", {
      inspectedAlbumName: inspectedAlbum?.name,
      inspectedAlbumCount: inspectedAlbum?.tracks.length,
      album,
      lock,
      trackPaths,
    });
    if (!inspectedAlbum || !inspectedAlbum.tracks.length) return;
    const targetSet = new Set(trackPaths);
    const targets = trackPaths.length
      ? inspectedAlbum.tracks.filter((tr) => targetSet.has(tr.path) || targetSet.has(tr.key))
      : inspectedAlbum.tracks;
    console.log("[ALBUM_MOVE] targets", targets.map((t) => ({ path: t.path, album: t.album })));
    if (!targets.length) return;

    let updatedRaw: RawTrack[] | null = null;
    for (const tr of targets) {
      updatedRaw = await setTrackAlbum(tr.path, album, lock);
    }
    console.log("[ALBUM_MOVE] updatedRaw count", updatedRaw?.length);
    if (updatedRaw) {
      const targetSetCheck = new Set(targets.map((t) => t.path));
      const sample = updatedRaw
        .filter((r) => targetSetCheck.has(r.path))
        .map((r) => ({ path: r.path, album: r.album }));
      console.log("[ALBUM_MOVE] updatedRaw targets after setTrackAlbum", sample);
      setLib(toTracks(updatedRaw));
    }

    const remaining = inspectedAlbum.tracks.filter((tr) => !targets.some((t) => t.key === tr.key));
    console.log("[ALBUM_MOVE] remaining in inspectedAlbum", remaining.length);
    if (remaining.length === 0 && album?.trim()) {
      const nextName = album.trim();
      console.log("[ALBUM_MOVE] switching inspected.albumName ->", nextName);
      setInspected((curTarget) =>
        curTarget?.source === "library"
          ? { ...curTarget, albumName: nextName }
          : curTarget
      );
    }

    setNote(
      album
        ? lock
          ? `Assigned & locked ${targets.length} track(s) to "${album}".`
          : `Assigned ${targets.length} track(s) to "${album}".`
        : `Cleared manual album for ${targets.length} track(s).`
    );
  };

  const handleInspectPlay = (requestedTrackIdx = 0) => {
    if (!inspected) return;
    if (inspected.source === "library") {
      if (!inspectedAlbum) return;
      setExitHiddenKey(inspectedAlbum.name);
      setInspected(null);
      setInspectPhase("closed");
      startAlbum(inspectedAlbum, requestedTrackIdx);
      return;
    }
    const qIdx = queueRef.current.findIndex((x) => x.id === inspected.id);
    if (qIdx < 0) {
      setSourceHidden(false);
      setInspected(null);
      setInspectPhase("closed");
      return;
    }
    const it = queueRef.current[qIdx];
    const tIdx = Math.max(0, Math.min(it.tracks.length - 1, requestedTrackIdx));
    setSourceHidden(false);
    setInspected(null);
    setInspectPhase("closed");

    if (qIdx === idx && tIdx === safeTrackIdx) {
      play();
      if (view === "library") goToView("listen");
    } else if (qIdx === idx) {
      jump(qIdx, tIdx);
      if (view === "library") goToView("listen");
    } else if (view === "listen" && tray && !prefersReducedMotion()) {
      handleExtractStart(qIdx, tIdx);
      setExtractReq({ id: it.id, seq: ++extractSeqRef.current });
    } else {
      jump(qIdx, tIdx);
      if (view === "library") goToView("listen");
    }
  };

  const handleInspectQueueAction = (mode: "next" | "end") => {
    if (!inspectedAlbum) return;
    if (mode === "next") playAlbumNext(inspectedAlbum);
    else addAlbum(inspectedAlbum);
    setSourceHidden(false);
    setInspected(null);
    setInspectPhase("closed");
    setTray(true);
  };

  const handleInspectTrackQueue = (tr: InspectTrack, mode: "next" | "end") => {
    const artKey = inspected?.source === "library"
      ? inspectedAlbum?.tracks[0]?.key ?? tr.key
      : inspectedQueueItem?.artKey ?? tr.key;
    queueSingle(tr, artKey, mode);
  };

  const handleInspectRemove = () => {
    if (inspectedQueueIdx < 0 || inspectedQueueIdx === idx) return;
    removeAt(inspectedQueueIdx);
    setSourceHidden(false);
    setInspected(null);
    setInspectPhase("closed");
  };

  keys.current = (e) => {
    if ((e.target as HTMLElement).tagName === "INPUT") return;
    if (pressOpenRef.current && (e.key === "q" || e.key === "l")) return;
    if (e.code === "Space") { e.preventDefault(); toggle(); }
    else if (e.code === "ArrowRight") {
      if (e.shiftKey) next();
      else if (IS_LINUX) {
        const t = Math.min(cur?.duration || Infinity, nativeState.current.position + 5);
        nativeState.current.position = t;
        if (analysisRef.current) analysisRef.current.position = t;
        void audioSeek(t);
      } else audio.currentTime += 5;
      setScrubTick((n) => n + 1);
    } else if (e.code === "ArrowLeft") {
      if (e.shiftKey) prev();
      else if (IS_LINUX) {
        const t = Math.max(0, nativeState.current.position - 5);
        nativeState.current.position = t;
        if (analysisRef.current) analysisRef.current.position = t;
        void audioSeek(t);
      } else audio.currentTime -= 5;
      setScrubTick((n) => n + 1);
    } else if (!inspectedRef.current && e.key === "q") setTray((t) => !t);
    else if (!inspectedRef.current && e.key === "l") goToView(viewRef.current === "listen" ? "library" : "listen");
  };
  useEffect(() => {
    const f = (e: KeyboardEvent) => keys.current(e);
    addEventListener("keydown", f);
    return () => removeEventListener("keydown", f);
  }, []);

  useEffect(() => {
    if (!tray || inspected) return;
    const onPointerDown = (e: PointerEvent) => {
      if (document.body.dataset.libDragging === "1") return;
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (
        target.closest(".tray") ||
        target.closest(".lib-bar") ||
        target.closest(".nav") ||
        target.closest(".transport") ||
        target.closest(".insp-overlay")
      ) {
        return;
      }
      setTray(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [tray, inspected]);

  const ang = (e: React.PointerEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    return Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2));
  };
  const recDown = (e: React.PointerEvent) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    rec.current = { a: ang(e), moved: 0, was: IS_LINUX ? playing : !audio.paused };
  };
  const recMove = (e: React.PointerEvent) => {
    const r = rec.current;
    if (!r || !cur) return;
    const a = ang(e);
    let d = a - r.a;
    if (d > Math.PI) d -= 2 * Math.PI;
    if (d < -Math.PI) d += 2 * Math.PI;
    r.a = a;
    r.moved += Math.abs(d);
    if (r.moved > 0.12) {
      if (!spin.current.scrubbing) {
        spin.current.scrubbing = true;
        if (IS_LINUX) void audioPause();
        else audio.pause();
      }
      spin.current.angle += d;
      invalidateSceneRef.current?.();
      const dur = IS_LINUX ? (cur.duration || 0) : (audio.duration || 0);
      const basePos = IS_LINUX ? nativeState.current.position : audio.currentTime;
      const nextPos = Math.min(dur, Math.max(0, basePos + (d / (2 * Math.PI)) * SECS_PER_REV));
      if (IS_LINUX) {
        nativeState.current.position = nextPos;
        if (analysisRef.current) analysisRef.current.position = nextPos;
        void audioSeek(nextPos);
      } else {
        audio.currentTime = nextPos;
      }
      setScrubTick((n) => n + 1);
    }
  };
  const recUp = () => {
    const r = rec.current;
    rec.current = null;
    if (!r) return;
    if (r.moved <= 0.12) toggle();
    else {
      spin.current.scrubbing = false;
      if (r.was) {
        if (IS_LINUX) void audioPlay();
        else audio.play().catch(() => {});
      }
    }
  };

  const queueSleeves = useMemo<QueueSleeve[]>(
    () =>
      queue.map((it, i) => ({
        id: it.id,
        artKey: it.artKey,
        kind: it.kind,
        title: it.name,
        artist: it.tracks[0] ? info(it.tracks[0]).artist : "",
        duration: it.tracks.reduce((sum, t) => sum + (t.duration || 0), 0),
        tracks: it.tracks.map((t) => {
          const ti = info(t);
          return { id: t.id, key: t.key, title: ti.title, artist: ti.artist, duration: t.duration };
        }),
        activeTrackIdx: i === idx ? safeTrackIdx : 0,
      })),
    [queue, idx, safeTrackIdx, meta]
  );

  const shownTitle = ci?.title ?? "";
  const pendingItem = pendingItemId ? queue.find((it) => it.id === pendingItemId) ?? null : null;
  const sceneTrackKey = sceneHoldNull || !curItem ? null : curItem.id + ":" + nonce;
  const sceneArt = pendingItem ? arts[pendingItem.artKey] ?? null : curItem ? arts[curItem.artKey] ?? null : null;
  const sceneArtist = pendingItem ? (pendingItem.tracks[0] ? info(pendingItem.tracks[0]).artist : "") : ci?.artist ?? "";
  const sceneTitle = pendingItem ? pendingItem.name : shownTitle;

  const hideListen =
    phase === "blank-to-library" ||
    phase === "enter-library" ||
    phase === "library" ||
    phase === "exit-library";
  const hideLibrary =
    phase === "listen" ||
    phase === "exit-listen" ||
    phase === "enter-listen" ||
    phase === "settle-listen";

  useEffect(() => {
    const onKeyDown = async (e: KeyboardEvent) => {
      if (e.key !== "F11") return;
      e.preventDefault();

      const win = getCurrentWindow();
      const isFull = await win.isFullscreen();
      await win.setFullscreen(!isFull);
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div className="app" style={{ ["--R" as string]: R + "px", ["--s" as string]: scale }}>
      <input ref={fileIn} type="file" multiple hidden onChange={loadViaInput} {...({ webkitdirectory: "" } as object)} />

      <div
        className={
          "pane listen" +
          (phase === "exit-listen" ? " away" : "") +
          (phase === "enter-listen" ? " hud-hidden" : "") +
          (phase === "settle-listen" ? " hud-enter" : "") +
          (tray ? " tray-open" : "")
        }
        style={{ display: hideListen ? "none" : undefined }}
      >
        <Scene
          active={!hideListen && !bgPaused && (playing || phase !== "listen" || Boolean(transfer) || Boolean(pendingItemId))}
          away={!prefersReducedMotion() && (phase === "exit-listen" || hideListen)}
          hudRef={hudRef}
          invalidateRef={invalidateSceneRef}
          spin={spin}
          playing={playing}
          trackKey={sceneTrackKey}
          instantSeatKey={instantSeatKey}
          bandFracs={bandFracs}
          art={sceneArt}
          artist={sceneArtist}
          title={sceneTitle}
          onSeated={() => seated.current()}
        />
        <div className="listen-hud" ref={hudRef}>
          <div className="lines" />
          <div className="frame" />

          <div className="title">
            <Flap text={curItem ? `${String(safeTrackIdx + 1).padStart(2, "0")}/${String(curItem.tracks.length).padStart(2, "0")}` : "--/--"} />
            <Flap text={cur ? shownTitle : "no disc"} base={120} min={6} />
            {cur && shownTitle.length > FLAP_MAX && <p className="full">{shownTitle}</p>}
            <p className="album">
              {cur
                ? [ci!.artist, ci!.feat && `feat. ${ci!.feat}`].filter(Boolean).join("  ") || "Unknown artist"
                : lib.length
                  ? "Open library to pick a disc"
                  : "Load a folder to begin"}
            </p>
            {curItem?.name && <p className="album sub">{curItem.kind === "single" ? `CUT · ${curItem.name}` : curItem.name}</p>}
            {cur && (
              <div className="tools">
                <button className="link" onClick={() => setEdit({ artist: ci!.artist, title: ci!.title, feat: ci!.feat })}>Edit info</button>
                <button className="link" onClick={retryArt}>Wrong art</button>
              </div>
            )}
            {edit && cur && (
              <div className="edit">
                {(["artist", "title", "feat"] as const).map((k) => (
                  <label key={k}>
                    <span>{k === "feat" ? "Featuring" : k[0].toUpperCase() + k.slice(1)}</span>
                    <input value={edit[k]} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} />
                  </label>
                ))}
                <div className="tools">
                  <button className="btn" onClick={() => { saveMeta(cur.key, edit); setEdit(null); }}>Save</button>
                  <button className="btn" onClick={() => setEdit(null)}>Cancel</button>
                </div>
              </div>
            )}
          </div>
          <Lyrics
            audio={audio}
            analysis={IS_LINUX ? analysisRef : undefined}
            active={playing && focused}
            onSeek={
              IS_LINUX
                ? (secs) => {
                    nativeState.current.position = secs;
                    if (analysisRef.current) analysisRef.current.position = secs;
                    void audioSeek(secs);
                    setScrubTick((n) => n + 1);
                  }
                : undefined
            }
            path={cur?.path}
            artist={ci?.artist}
            title={ci?.title}
            album={cur?.album}
            duration={cur?.duration}
          />
          <nav className="nav">
            <Button onClick={loadFolder}>Load folder</Button>
            <Button activeDot={tray} onClick={() => setTray((t) => !t)}>Queue</Button>
            <Button onClick={() => goToView("library")}>Library</Button>
          </nav>

          <Instruments
            audio={audio}
            graph={graph}
            analysis={IS_LINUX ? analysisRef : undefined}
            active={playing && focused}
            scrubTick={scrubTick}
            spin={spin}
            bandFracs={bandFracs}
            trackStartFrac={trackStartFrac}
            trackSpanFrac={trackSpanFrac}
            releaseTotalDur={releaseTotalDur}
            onSeekReleaseFrac={handleSeekReleaseFrac}
            R={R} w={win.w} h={win.h} s={scale}
          />

          <div
            className="scrub"
            style={{ width: R * 1.8, height: R * 1.8, cursor: cur ? "grab" : "default" }}
            onPointerDown={recDown}
            onPointerMove={recMove}
            onPointerUp={recUp}
          />
          {note && <div className="note" style={{ zIndex: 50 }}>{note}</div>}

          <div className="transport">
            <Button onClick={prev}>Prev</Button>
            <Button variant="go" onClick={toggle}>{playing ? "Pause" : "Play"}</Button>
            <Button onClick={next}>Next</Button>
          </div>
        </div>
      </div>

      {transfer && (
        <FlyingDisc
          key={transfer.id}
          transfer={transfer}
          artUrl={arts[transfer.artKey] ?? null}
          spin={spin}
          onLand={handleDiscLand}
        />
      )}

      <div
        className={
          "pane library" +
          (phase === "enter-library" || phase === "library" ? " in" : "") +
          (phase === "exit-library" ? " out" : "") +
          (pressOpen ? " aside" : "")
        }
        style={{ display: hideLibrary ? "none" : undefined }}
      >
        {(!hideLibrary) && (
          <NewLibrary
            releases={libraryReleases}
            queueOpen={tray}
            inView={phase === "enter-library" || phase === "library" || phase === "exit-library"}
            paused={libPausedForPress}
            inspectedKey={inspected?.source === "library" ? inspected.albumName : exitHiddenKey}
            hideInspected={sourceHidden || Boolean(exitHiddenKey)}
            originGetterRef={albumOriginGetterRef}
            onToggleQueue={() => setTray((t) => !t)}
            onDropToQueue={(rel) => {
              const full = albums.find((a) => a.name === rel.key);
              if (full) addAlbum(full);
            }}
            onClose={() => goToView("listen")}
            pressLabel={
              press.state.stage === "pressing" ? `Press ${Math.floor(press.state.progress * 100)}%`
                : press.state.stage === "ready" ? "Press ready"
                : press.state.stage === "error" ? "Press failed"
                : "Press"
            }
            onOpenPress={() => {
              setTray(false);
              setPressOpen(true);
            }}
            onInspect={(rel, origin) => {
              const full = albums.find((a) => a.name === rel.key);
              if (full) openInspectAlbum(full, origin);
            }}
          />
        )}
      </div>

      <Press
        open={pressOpen}
        state={press.state}
        onStart={press.start}
        onReset={press.reset}
        onFiled={filePressed}
        onClose={() => setPressOpen(false)}
      />

      <QueueBin
        open={tray}
        viewPhase={phase}
        paused={bgPaused}
        items={queueSleeves}
        idx={idx}
        arts={arts}
        repeat={repeat}
        liveFrac={liveFrac}
        activeOnPlatterId={!sceneHoldNull && curItem ? curItem.id : null}
        flyingId={transfer?.itemId ?? null}
        inspectedId={inspected?.source === "queue" ? inspected.id : null}
        inspectPhase={inspectPhase}
        hideInspected={sourceHidden}
        originGetterRef={trayOriginGetterRef}
        extractReq={extractReq}
        fmt={fmt}
        onInspect={openInspectQueue}
        onJump={jump}
        onQueueSingle={queueSingle}
        onExtractStart={handleExtractStart}
        onLaunch={handleDiscLaunch}
        onRemove={removeAt}
        onReorder={reorder}
        onShuffle={shuffleUpcoming}
        onCycleRepeat={cycleRepeat}
        onClear={clearUpcoming}
      />

      <Inspect
        item={inspectItem}
        origin={inspected?.origin ?? null}
        getOrigin={getInspectOrigin}
        onPhaseChange={handleInspectPhaseChange}
        onSourceHidden={handleInspectSourceHidden}
        fmt={fmt}
        onClose={handleInspectClose}
        onPlay={handleInspectPlay}
        onPlayNext={inspected?.source === "library" ? () => handleInspectQueueAction("next") : undefined}
        onAddQueue={inspected?.source === "library" ? () => handleInspectQueueAction("end") : undefined}
        onPlayTrackNext={(tr) => handleInspectTrackQueue(tr, "next")}
        onAddTrackQueue={(tr) => handleInspectTrackQueue(tr, "end")}
        onRemove={inspected?.source === "queue" ? handleInspectRemove : undefined}
        albums={albums}
        arts={arts}
        onSaveAlbum={handleInspectSaveAlbum}
      />
    </div>
  );
}
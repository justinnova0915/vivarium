import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import Scene, { platterRadius } from "./Scene";
import type { Spin } from "./Scene";
import QueueBin from "./queue";
import { parseName } from "./parse";
import { AUDIO_MIME, browserFiles, fetchArt, fileUrl, imageMime, importArt, pickFolder, scan } from "./tauri";
import type { RawTrack } from "./tauri";
import "./App.css";

type Track = {
  id: string; key: string; path: string; mime: string; folder: string;
  title: string; artist: string; feat: string; album: string; art: string | null; duration: number;
};
type Meta = { title?: string; artist?: string; feat?: string; art?: string; artIndex?: number };
type Graph = { ctx: AudioContext; an: AnalyserNode; anL: AnalyserNode; anR: AnalyserNode };
type RepeatMode = "off" | "all" | "one";

const AUDIO = /\.(mp3|flac|m4a|wav|ogg|opus|aac)$/i;
const SECS_PER_REV = 6; // dragging the record one full turn moves 6 seconds
const SET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .-/";
const FLAP_MAX = 20;
const fmt = (s: number) => {
  if (!isFinite(s) || s < 0) s = 0;
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
};

/* ---------- split-flap (track index + short title only) ---------- */
function Cell({ ch, delay }: { ch: string; delay: number }) {
  const [shown, setShown] = useState(ch);
  const [k, setK] = useState(0);
  useEffect(() => {
    if (shown === ch) return;
    let n = 0, id = 0;
    const t = window.setTimeout(() => {
      id = window.setInterval(() => {
        n++;
        setK((x) => x + 1);
        if (n >= 6) {
          setShown(ch);
          clearInterval(id);
        } else setShown(SET[Math.floor(Math.random() * SET.length)]);
      }, 50);
    }, delay);
    return () => {
      clearTimeout(t);
      clearInterval(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ch]);
  return (
    <span className={"cell" + (shown === " " ? " blank" : "")}>
      <b key={k}>{shown}</b>
    </span>
  );
}
function Flap({ text, base = 0, min = 5 }: { text: string; base?: number; min?: number }) {
  const t = (text.length > FLAP_MAX ? text.slice(0, FLAP_MAX - 1) + "…" : text).toUpperCase();
  const len = Math.max(min, [...t].length);
  const cs = [...t];
  return (
    <div className="flap">
      {Array.from({ length: len }, (_, i) => (
        <Cell key={i} ch={cs[i] ?? " "} delay={base + i * 35} />
      ))}
    </div>
  );
}

/* ---------- silkscreened instruments ---------- */
function Instruments(p: {
  audio: HTMLAudioElement;
  graph: React.MutableRefObject<Graph | null>;
  spin: React.MutableRefObject<Spin>;
  R: number; w: number; h: number; s: number;
}) {
  const { audio, graph, spin, R, w, h, s } = p;
  const [, tick] = useReducer((x: number) => x + 1, 0);
  const meter = useRef<HTMLCanvasElement>(null);
  const phase = useRef<HTMLCanvasElement>(null);
  const scope = useRef<HTMLCanvasElement>(null);
  const lv = useRef<number[]>(Array(16).fill(0));
  const peak = useRef(-90);
  const sRef = useRef(s);
  sRef.current = s;

  useEffect(() => {
    let raf = 0;
    const fit = (c: HTMLCanvasElement, cw: number, ch: number) => {
      const d = (devicePixelRatio || 1) * sRef.current; // css zoom scales the box, so scale the backing store too
      if (c.width !== Math.round(cw * d)) {
        c.width = Math.round(cw * d);
        c.height = Math.round(ch * d);
      }
      const g = c.getContext("2d")!;
      g.setTransform(d, 0, 0, d, 0, 0);
      g.clearRect(0, 0, cw, ch);
      return g;
    };
    const loop = () => {
      const gr = graph.current;
      const an = gr?.an;
      const mg = fit(meter.current!, 112, 168);
      const pg = fit(phase.current!, 112, 112);
      const sg = fit(scope.current!, 240, 64);

      const f = new Uint8Array(an ? an.frequencyBinCount : 0);
      const t = new Uint8Array(an ? an.fftSize : 0);
      const tL = new Uint8Array(gr ? gr.anL.fftSize : 0);
      const tR = new Uint8Array(gr ? gr.anR.fftSize : 0);

      if (an && gr) {
        an.getByteFrequencyData(f);
        an.getByteTimeDomainData(t);
        gr.anL.getByteTimeDomainData(tL);
        gr.anR.getByteTimeDomainData(tR);
      }

      /* spectrum */
      for (let b = 0; b < 16; b++) {
        let v = 0;
        if (an) {
          const lo = Math.floor(2 * Math.pow(350, b / 16));
          const hi = Math.max(lo + 1, Math.floor(2 * Math.pow(350, (b + 1) / 16)));
          let sum = 0;
          for (let i = lo; i < hi; i++) sum += f[i];
          v = sum / (hi - lo) / 255;
        }
        lv.current[b] = Math.max(v, lv.current[b] - 0.025);
        const lit = Math.round(Math.pow(lv.current[b], 1.4) * 24);
        for (let k = 0; k < 24; k++) {
          mg.fillStyle = k < lit ? (k >= 21 ? "#ff4f1f" : "#171716") : "rgba(23,23,22,.12)";
          mg.fillRect(b * 7, 168 - (k + 1) * 7 + 1, 5, 5);
        }
      }

      /* X-Y phase scope (L vs R) */
      pg.strokeStyle = "rgba(23,23,22,.14)";
      pg.lineWidth = 1;
      pg.strokeRect(0.5, 0.5, 111, 111);
      pg.beginPath();
      pg.moveTo(56, 0); pg.lineTo(56, 112);
      pg.moveTo(0, 56); pg.lineTo(112, 56);
      pg.stroke();
      pg.setLineDash([2, 3]);
      pg.beginPath();
      pg.moveTo(0, 0); pg.lineTo(112, 112);
      pg.moveTo(112, 0); pg.lineTo(0, 112);
      pg.stroke();
      pg.setLineDash([]);

      if (gr && tL.length) {
        pg.strokeStyle = "rgba(23,23,22,.75)";
        pg.lineWidth = 1;
        pg.beginPath();
        const step = Math.max(1, Math.floor(tL.length / 256));
        for (let i = 0; i < tL.length; i += step) {
          const l = (tL[i] - 128) / 128;
          const r = (tR[i] - 128) / 128;
          const x = 56 + (r - l) * 38;
          const y = 56 - (r + l) * 38;
          if (i === 0) pg.moveTo(x, y);
          else pg.lineTo(x, y);
        }
        pg.stroke();
      } else {
        pg.fillStyle = "#171716";
        pg.fillRect(55, 55, 2, 2);
      }

      /* waveform */
      sg.strokeStyle = "rgba(23,23,22,.25)";
      sg.beginPath();
      sg.moveTo(0, 32);
      sg.lineTo(240, 32);
      sg.stroke();
      sg.strokeStyle = "#171716";
      sg.beginPath();
      let pk = 0;
      for (let x = 0; x < 240; x++) {
        const v = an ? (t[Math.floor((x / 240) * t.length)] - 128) / 128 : 0;
        pk = Math.max(pk, Math.abs(v));
        sg.lineTo(x, 32 - v * 30);
      }
      sg.stroke();
      peak.current = Math.max(pk > 0.0001 ? 20 * Math.log10(pk) : -90, peak.current - 0.6);
      tick();
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [graph]);

  const dur = audio.duration || 0;
  const el = audio.currentTime || 0;
  const frac = dur ? el / dur : 0;
  const cx = w / 2, cy = h / 2, r0 = R + 22;
  const seek = (e: React.PointerEvent) => {
    if (!dur) return;
    const a = Math.atan2(e.clientY - cy, e.clientX - cx) + Math.PI / 2;
    audio.currentTime = ((((a / (2 * Math.PI)) % 1) + 1) % 1) * dur;
  };
  const sr = graph.current?.ctx.sampleRate;
  const row = (k: string, v: string, u?: string) => (
    <div key={k}>
      <dt>{k}</dt>
      <dd>{v}{u && <small>{u}</small>}</dd>
    </div>
  );

  return (
    <>
      <svg className="ring" width={w} height={h}>
        {Array.from({ length: 120 }, (_, i) => {
          const major = i % 10 === 0;
          const on = i / 120 < frac;
          return (
            <line
              key={i}
              x1={cx} y1={cy - r0} x2={cx} y2={cy - r0 - (major ? 14 : 7)}
              transform={`rotate(${(i / 120) * 360} ${cx} ${cy})`}
              stroke={on ? "#ff4f1f" : "#171716"}
              strokeOpacity={on ? 1 : major ? 0.7 : 0.35}
              strokeWidth={major ? 2 : 1.5}
            />
          );
        })}
        <text x={cx} y={cy - r0 - 22} textAnchor="middle">000</text>
        <text x={cx + r0 + 26} y={cy + 3} textAnchor="start">090</text>
        <text x={cx} y={cy + r0 + 28} textAnchor="middle">180</text>
        <text x={cx - r0 - 26} y={cy + 3} textAnchor="end">270</text>
        <circle
          className="seek" cx={cx} cy={cy} r={r0 + 8} fill="none" stroke="transparent" strokeWidth={34}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            seek(e);
          }}
          onPointerMove={(e) => e.buttons && seek(e)}
        />
      </svg>
      <dl className="read">
        {row("Speed", ((spin.current.speed * 30) / Math.PI).toFixed(1), "rpm")}
        {row("Rate", sr ? (sr / 1000).toFixed(1) : "-", sr ? "kHz" : "")}
        {row("Elapsed", fmt(el))}
        {row("Remaining", fmt(Math.max(0, dur - el)))}
        {row("Peak", peak.current > -89 ? peak.current.toFixed(1) : "-inf", "dB")}
      </dl>
      <div className="meters"><canvas ref={meter} style={{ width: 112, height: 168 }} /><span>Spectrum</span></div>
      <div className="phase"><canvas ref={phase} style={{ width: 112, height: 112 }} /><span>Phase (L/R)</span></div>
      <div className="scope"><canvas ref={scope} style={{ width: 240, height: 64 }} /><span>Waveform</span></div>
    </>
  );
}

/* ---------- app ---------- */
export default function App() {
  const [lib, setLib] = useState<Track[]>([]);
  const [queue, setQueue] = useState<Track[]>([]);
  const [idx, setIdx] = useState(0);
  const [nonce, setNonce] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [view, setView] = useState<"listen" | "library">("listen");
  const [tray, setTray] = useState(false);
  const [repeat, setRepeat] = useState<RepeatMode>("off");
  const [q, setQ] = useState("");
  const [win, setWin] = useState({ w: innerWidth, h: innerHeight });
  const [meta, setMeta] = useState<Record<string, Meta>>(() => {
    try { return JSON.parse(localStorage.getItem("vivarium.meta") || "{}"); } catch { return {}; }
  });
  const [arts, setArts] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const [edit, setEdit] = useState<{ artist: string; title: string; feat: string } | null>(null);

  const audio = useMemo(() => new Audio(), []);
  const graph = useRef<Graph | null>(null);
  const spin = useRef<Spin>({ angle: 0, speed: 0, scrubbing: false });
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
  const curRef = useRef<Track | undefined>(undefined);

  const cur = queue[idx];
  curRef.current = cur;
  const R = platterRadius(win.w, win.h);
  const scale = Math.max(0.9, Math.min(1.7, Math.min(win.w, win.h) / 820));

  const info = (t: Track) => {
    const m = metaRef.current[t.key] || {};
    return { title: m.title ?? t.title, artist: m.artist ?? t.artist, feat: m.feat ?? t.feat };
  };
  const ci = cur ? info(cur) : null;
  const liveFrac = audio.duration ? Math.min(1, audio.currentTime / audio.duration) : 0;

  useEffect(() => {
    const f = () => setWin({ w: innerWidth, h: innerHeight });
    addEventListener("resize", f);
    return () => removeEventListener("resize", f);
  }, []);
  useEffect(() => {
    metaRef.current = meta;
    try { localStorage.setItem("vivarium.meta", JSON.stringify(meta)); } catch { /* ignore */ }
  }, [meta]);
  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(""), 4000);
    return () => clearTimeout(t);
  }, [note]);

  /* ----- audio graph ----- */
  const ensureGraph = () => {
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
    if (audio.src) audio.play().catch(() => {});
    setPlaying(true);
  };
  const pause = () => {
    wantPlay.current = false;
    audio.pause();
    setPlaying(false);
  };
  const toggle = () => cur && (playing ? pause() : play());
  const next = () => {
    if (repeat === "one" && cur) {
      audio.currentTime = 0;
      audio.play().catch(() => {});
      return;
    }
    if (idx < queue.length - 1) setIdx(idx + 1);
    else if (repeat === "all" && queue.length) setIdx(0);
    else {
      pause();
      audio.currentTime = 0;
    }
  };
  const prev = () => (audio.currentTime > 3 || idx === 0 ? (audio.currentTime = 0) : setIdx(idx - 1));

  // called when the new disc has landed on the platter
  seated.current = async () => {
    const t = cur;
    if (!t) return;
    const token = ++seatToken.current;
    try {
      const url = await fileUrl(t.path, t.mime);
      if (token !== seatToken.current) return URL.revokeObjectURL(url);
      if (curUrl.current) URL.revokeObjectURL(curUrl.current);
      curUrl.current = url;
      audio.src = url;
      if (wantPlay.current) audio.play().catch(() => {});
    } catch {
      setNote("Couldn't read that file.");
    }
  };
  useEffect(() => {
    audio.pause(); // old disc comes off silent
  }, [cur?.id, nonce, audio]);
  useEffect(() => {
    audio.onended = () => next();
  });

  /* ----- art: embedded -> online -> (you drop one) ----- */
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
    } catch { /* no art is fine */ } finally {
      busy.current.delete(t.key);
    }
  };
  const forget = (key: string) => {
    const { [key]: _gone, ...rest } = artsRef.current;
    artsRef.current = rest;
    setArts(rest);
  };
  const retryArt = async () => {
    const t = cur;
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
    if (cur) ensureArt(cur, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cur?.key]);

  // drop an image on the window to set the current track's art
  useEffect(() => {
    let un: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent(async (e) => {
        if (e.payload.type !== "drop") return;
        const p = e.payload.paths.find((x) => /\.(jpe?g|png|webp)$/i.test(x));
        const c = curRef.current;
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // library view: quietly look up art for each album, one at a time
  useEffect(() => {
    if (view !== "library") return;
    let dead = false;
    (async () => {
      for (const a of albums) {
        if (dead) return;
        const t = a.tracks[0];
        if (!artsRef.current[t.key]) {
          await ensureArt(t, true);
          await new Promise((r) => setTimeout(r, 300));
        }
      }
    })();
    return () => { dead = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, lib]);

  /* ----- loading ----- */
  const startAlbum = (tracks: Track[]) => {
    ensureGraph();
    wantPlay.current = true;
    audio.pause();
    setQueue(tracks);
    setIdx(0);
    setNonce((n) => n + 1);
    setPlaying(true);
    setView("listen");
  };
  const ingest = (raws: RawTrack[]) => {
    const rs = [...raws].sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
    const tracks: Track[] = rs.map((r, i) => {
      const p = parseName(r.title || r.file_name);
      const ext = (r.path.split(".").pop() || "").toLowerCase();
      return {
        id: `${i}:${r.path}`, key: r.path, path: r.path, mime: AUDIO_MIME[ext] ?? "audio/mpeg", folder: r.folder,
        title: p.title, artist: r.artist || p.artist, feat: p.feat, album: r.album || "", art: r.art,
        duration: r.duration || 0,
      };
    });
    if (!tracks.length) return setNote("No audio files found in that folder.");
    triedOnline.current.clear();
    artsRef.current = {};
    setArts({});
    setLib(tracks);
    startAlbum(tracks);
  };
  const loadFolder = async () => {
    try {
      const dir = await pickFolder();
      if (!dir) return;
      ingest(await scan(dir));
    } catch {
      setNote("Native loader failed, using the browser picker.");
      fileIn.current?.click();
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

  /* ----- queue ----- */
  const reorder = (from: number, to: number) => {
    if (from === to || to < 0 || to >= queue.length) return;
    const id = cur?.id;
    const a = [...queue];
    const [item] = a.splice(from, 1);
    a.splice(to, 0, item);
    setQueue(a);
    setIdx(Math.max(0, a.findIndex((t) => t.id === id)));
  };
  const removeAt = (i: number) => {
    setQueue(queue.filter((_, k) => k !== i));
    if (i < idx) setIdx(idx - 1);
  };
  const jump = (i: number) => {
    ensureGraph();
    wantPlay.current = true;
    setPlaying(true);
    if (i === idx) audio.play().catch(() => {});
    else setIdx(i);
  };
  const addAlbum = (tracks: Track[]) => {
    const fresh = tracks.filter((t) => !queue.some((x) => x.id === t.id));
    if (!fresh.length) return setNote("Already in queue.");
    setQueue((qs) => [...qs, ...fresh]);
    setNote(`Queued ${fresh.length} track${fresh.length === 1 ? "" : "s"}.`);
  };
  const playAlbumNext = (tracks: Track[]) => {
    const fresh = tracks.filter((t) => !queue.some((x) => x.id === t.id));
    if (!fresh.length) return setNote("Already in queue.");
    setQueue((qs) => {
      if (!qs.length) return fresh;
      const before = qs.slice(0, idx + 1);
      const after = qs.slice(idx + 1);
      return [...before, ...fresh, ...after];
    });
    setNote(`Playing next: ${fresh.length} track${fresh.length === 1 ? "" : "s"}.`);
  };
  const shuffleUpcoming = () => {
    if (queue.length - (idx + 1) <= 1) return;
    const head = queue.slice(0, idx + 1);
    const tail = [...queue.slice(idx + 1)];
    for (let i = tail.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [tail[i], tail[j]] = [tail[j], tail[i]];
    }
    setQueue([...head, ...tail]);
    setNote("Upcoming shuffled.");
  };
  const clearUpcoming = () => {
    if (!cur) return;
    setQueue([cur]);
    setIdx(0);
    setNote("Cleared upcoming tracks.");
  };
  const cycleRepeat = () => {
    setRepeat((r) => (r === "off" ? "all" : r === "all" ? "one" : "off"));
  };

  keys.current = (e) => {
    if ((e.target as HTMLElement).tagName === "INPUT") return;
    if (e.code === "Space") { e.preventDefault(); toggle(); }
    else if (e.code === "ArrowRight") e.shiftKey ? next() : (audio.currentTime += 5);
    else if (e.code === "ArrowLeft") e.shiftKey ? prev() : (audio.currentTime -= 5);
    else if (e.key === "q") setTray((t) => !t);
    else if (e.key === "l") setView((v) => (v === "listen" ? "library" : "listen"));
  };
  useEffect(() => {
    const f = (e: KeyboardEvent) => keys.current(e);
    addEventListener("keydown", f);
    return () => removeEventListener("keydown", f);
  }, []);

  /* ----- drag the record to scrub; click it to play/pause ----- */
  const ang = (e: React.PointerEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    return Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2));
  };
  const recDown = (e: React.PointerEvent) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    rec.current = { a: ang(e), moved: 0, was: !audio.paused };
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
        audio.pause();
      }
      spin.current.angle += d;
      const dur = audio.duration || 0;
      audio.currentTime = Math.min(dur, Math.max(0, audio.currentTime + (d / (2 * Math.PI)) * SECS_PER_REV));
    }
  };
  const recUp = () => {
    const r = rec.current;
    rec.current = null;
    if (!r) return;
    if (r.moved <= 0.12) toggle();
    else {
      spin.current.scrubbing = false;
      if (r.was) audio.play().catch(() => {});
    }
  };

  const albums = useMemo(() => {
    const m = new Map<string, Track[]>();
    lib.forEach((t) => {
      const k = t.album || t.folder || "Loose tracks";
      const a = m.get(k) || [];
      a.push(t);
      m.set(k, a);
    });
    const s = q.trim().toLowerCase();
    return [...m]
      .map(([name, tracks]) => ({ name, tracks }))
      .filter((a) => !s || a.name.toLowerCase().includes(s) || a.tracks.some((t) => `${t.title} ${t.artist}`.toLowerCase().includes(s)));
  }, [lib, q]);

  const shownTitle = ci?.title ?? "";
  return (
    <div className="app" style={{ ["--R" as string]: R + "px", ["--s" as string]: scale }}>
      <input ref={fileIn} type="file" multiple hidden onChange={loadViaInput} {...({ webkitdirectory: "" } as object)} />

      <div className={"pane listen" + (view === "library" ? " away" : "")}>
        <Scene
          active={view === "listen"}
          spin={spin}
          playing={playing}
          trackKey={cur ? cur.id + ":" + nonce : null}
          art={cur ? arts[cur.key] ?? null : null}
          artist={ci?.artist ?? ""}
          title={shownTitle}
          onSeated={() => seated.current()}
        />
        <div className="lines" />
        <div className="frame" />
        <div className="stamp">Vivarium / DD-01 / 33.3 RPM</div>

        <div className="title">
          <Flap text={cur ? `${String(idx + 1).padStart(2, "0")}/${String(queue.length).padStart(2, "0")}` : "--/--"} />
          <Flap text={cur ? shownTitle : "no disc"} base={120} min={6} />
          {cur && shownTitle.length > FLAP_MAX && <p className="full">{shownTitle}</p>}
          <p className="album">
            {cur ? [ci!.artist, ci!.feat && `feat. ${ci!.feat}`].filter(Boolean).join("  ") || "Unknown artist" : "Load a folder to begin"}
          </p>
          {cur?.album && <p className="album sub">{cur.album}</p>}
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

        <nav className="nav">
          <button className="btn" onClick={loadFolder}>Load folder</button>
          <button className={"btn" + (tray ? " active-dot" : "")} onClick={() => setTray((t) => !t)}>Queue</button>
          <button className="btn" onClick={() => setView("library")}>Library</button>
        </nav>

        <Instruments audio={audio} graph={graph} spin={spin} R={R} w={win.w} h={win.h} s={scale} />

        <div
          className="scrub"
          style={{ width: R * 1.8, height: R * 1.8, cursor: cur ? "grab" : "default" }}
          onPointerDown={recDown}
          onPointerMove={recMove}
          onPointerUp={recUp}
        />
        {!cur && <button className="btn go load" onClick={loadFolder}>Load folder</button>}
        {note && <div className="note">{note}</div>}

        <div className="transport">
          <button className="btn" onClick={prev}>Prev</button>
          <button className="btn go" onClick={toggle}>{playing ? "Pause" : "Play"}</button>
          <button className="btn" onClick={next}>Next</button>
        </div>

        <QueueBin
          open={tray}
          queue={queue}
          idx={idx}
          arts={arts}
          repeat={repeat}
          liveFrac={liveFrac}
          info={(t) => info(t as Track)}
          fmt={fmt}
          onJump={jump}
          onRemove={removeAt}
          onReorder={reorder}
          onShuffle={shuffleUpcoming}
          onCycleRepeat={cycleRepeat}
          onClear={clearUpcoming}
        />
      </div>

      <div className={"pane library" + (view === "library" ? " in" : "")}>
        <header className="libhead">
          <button className="btn" onClick={() => setView("listen")}>Back to deck</button>
          <input className="search" placeholder="Search albums, artists and tracks" value={q} onChange={(e) => setQ(e.target.value)} />
          <span>{albums.length} albums</span>
        </header>
        <div className="rack" onWheel={(e) => (e.currentTarget.scrollLeft += e.deltaY + e.deltaX)}>
          {albums.map((a) => {
            const img = arts[a.tracks[0].key];
            const albumDur = a.tracks.reduce((sum, t) => sum + (t.duration || 0), 0);
            return (
              <div className="sleeve" key={a.name}>
                <button className={"cover" + (img ? "" : " blank")} onClick={() => startAlbum(a.tracks)}>
                  {img ? <img src={img} alt="" /> : <span>{a.name}</span>}
                </button>
                <div className="cap">
                  <b>{a.name}</b>
                  <i>{a.tracks.length} tracks{albumDur ? ` · ${fmt(albumDur)}` : ""}</i>
                  <div className="cap-acts">
                    <button className="link" onClick={() => playAlbumNext(a.tracks)}>Play next</button>
                    <button className="link" onClick={() => addAlbum(a.tracks)}>Queue</button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
        <div className="ledge" />
        {!albums.length && <p className="empty mid">{lib.length ? "No matches." : "Your library is empty. Load a folder from the deck."}</p>}
      </div>
    </div>
  );
}
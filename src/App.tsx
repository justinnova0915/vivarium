import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import Scene, { platterRadius } from "./Scene";
import type { Spin } from "./Scene";
import QueueBin from "./queue";
import type { DiscLaunch, ExtractRequest, OriginGetter, QueueSleeve, QueueTrack } from "./queue";
import Library from "./Library";
import type { AlbumGroup, LibraryTrack, QueueLaunch, RepeatMode } from "./Library";
import Inspect from "./Inspect";
import type { InspectItem, InspectOrigin, InspectPhase, InspectTrack } from "./Inspect";
import { parseName } from "./parse";
import { AUDIO_MIME, browserFiles, fetchArt, fileUrl, imageMime, importArt, pickFolder, scan } from "./tauri";
import type { RawTrack } from "./tauri";
import "./App.css";

type Track = LibraryTrack;
type Meta = { title?: string; artist?: string; feat?: string; art?: string; artIndex?: number };
type Graph = { ctx: AudioContext; an: AnalyserNode; anL: AnalyserNode; anR: AnalyserNode };
type QueueItem =
  | { kind: "release"; id: string; name: string; tracks: Track[]; artKey: string }
  | { kind: "single"; id: string; name: string; tracks: [Track]; artKey: string };

type InspectedTarget =
  | { source: "library"; albumName: string; origin?: InspectOrigin }
  | { source: "queue"; id: string; origin?: InspectOrigin };

type Transfer = {
  id: number;
  itemId: string;
  trackIdx: number;
  artKey: string;
  origin: DiscLaunch;
  title: string;
  artist: string;
  targetX: number;
  targetY: number;
  targetSize: number;
  phase: "fly" | "fade";
};

const AUDIO = /\.(mp3|flac|m4a|wav|ogg|opus|aac)$/i;
const SECS_PER_REV = 6;
const SET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .-/";
const FLAP_MAX = 20;
const RPM = (100 / 3) * (Math.PI / 30);
const PULL_MS = 260;
const ARC_MS = 540;
const FADE_MS = 100;
const LAND_FALLBACK_MS = 650;

const fmt = (s: number) => {
  if (!isFinite(s) || s < 0) s = 0;
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
};
const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
const easeInOutCubic = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const prefersReducedMotion = () =>
  typeof window !== "undefined" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const releaseId = (a: AlbumGroup) => `rel:${a.name}:${a.tracks[0]?.key ?? ""}`;

function drawArcText(g: CanvasRenderingContext2D, text: string, cx: number, cy: number, r: number, mid: number, bottom: boolean) {
  let chars = [...text];
  const width = (cs: string[]) => cs.reduce((a, ch) => a + g.measureText(ch).width, 0) / r;
  while (chars.length > 3 && width(chars) > 2.5) chars = [...chars.slice(0, -2), "…"];
  const w = chars.map((ch) => g.measureText(ch).width);
  let a = bottom ? mid + width(chars) / 2 : mid - width(chars) / 2;
  chars.forEach((ch, i) => {
    const half = w[i] / 2 / r;
    a += bottom ? -half : half;
    g.save();
    g.translate(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
    g.rotate(a + (bottom ? -Math.PI / 2 : Math.PI / 2));
    g.fillText(ch, 0, 0);
    g.restore();
    a += bottom ? -half : half;
  });
}

function drawVinylDisc(c: HTMLCanvasElement, title: string, artist: string, img: HTMLImageElement | null, targetSize: number) {
  const S = 1024;
  const cx = S / 2;
  const cy = S / 2;
  const grooveScale = 0.995;
  const labelR = cx * 0.3;
  const spindleR = Math.max(4, (4 / Math.max(40, targetSize / 2)) * cx);

  c.width = S;
  c.height = S;
  const g = c.getContext("2d")!;
  g.clearRect(0, 0, S, S);

  g.fillStyle = "#101010";
  g.beginPath();
  g.arc(cx, cy, cx, 0, Math.PI * 2);
  g.fill();

  for (let r = 190; r < 500; r += 2.2) {
    const h = Math.abs(Math.sin(r * 12.9898) * 43758.5453) % 1;
    g.strokeStyle = `rgba(255,255,255,${0.025 + 0.04 * h})`;
    g.lineWidth = 1;
    g.beginPath();
    g.arc(cx, cy, r * grooveScale, 0, Math.PI * 2);
    g.stroke();
  }

  g.strokeStyle = "#2a2a2a";
  g.lineWidth = cx * (0.995 - 0.982);
  g.beginPath();
  g.arc(cx, cy, cx * ((0.995 + 0.982) / 2), 0, Math.PI * 2);
  g.stroke();

  g.save();
  g.beginPath();
  g.arc(cx, cy, labelR, 0, Math.PI * 2);
  g.clip();
  if (img && img.naturalWidth > 0) {
    const ir = img.naturalWidth / img.naturalHeight;
    let sx = 0, sy = 0, sw = img.naturalWidth, sh = img.naturalHeight;
    if (ir > 1) {
      sw = img.naturalHeight;
      sx = (img.naturalWidth - sw) / 2;
    } else {
      sh = img.naturalWidth;
      sy = (img.naturalHeight - sh) / 2;
    }
    g.drawImage(img, sx, sy, sw, sh, cx - labelR, cy - labelR, labelR * 2, labelR * 2);
  } else {
    g.fillStyle = "#ecebe6";
    g.fillRect(cx - labelR, cy - labelR, labelR * 2, labelR * 2);
    g.fillStyle = "#171716";
    g.textAlign = "center";
    g.textBaseline = "middle";
    const fScale = labelR / 256;
    g.font = `600 ${30 * fScale}px 'Helvetica Neue', Arial, sans-serif`;
    drawArcText(g, title, cx, cy, 190 * fScale, -Math.PI / 2, false);
    if (artist) {
      g.font = `400 ${26 * fScale}px 'Helvetica Neue', Arial, sans-serif`;
      drawArcText(g, artist, cx, cy, 190 * fScale, Math.PI / 2, true);
    }
  }
  g.restore();

  g.fillStyle = "#e8e7e3";
  g.beginPath();
  g.arc(cx, cy, spindleR, 0, Math.PI * 2);
  g.fill();
}

function FlyingDisc({
  transfer,
  artUrl,
  spin,
  onLand,
}: {
  transfer: Transfer;
  artUrl: string | null;
  spin: React.MutableRefObject<Spin>;
  onLand: (id: number, itemId: string, trackIdx: number) => void;
}) {
  const maskRef = useRef<HTMLDivElement>(null);
  const discWrapRef = useRef<HTMLDivElement>(null);
  const spinRef = useRef<HTMLCanvasElement>(null);
  const shadowRef = useRef<HTMLDivElement>(null);
  const onLandRef = useRef(onLand);
  const transferRef = useRef(transfer);
  const spinRefObj = useRef(spin);
  const spinRadRef = useRef(0);
  const landedRef = useRef(false);
  const [img, setImg] = useState<HTMLImageElement | null>(null);

  onLandRef.current = onLand;
  transferRef.current = transfer;
  spinRefObj.current = spin;

  const baseSize = transfer.targetSize;
  const shadowSize = baseSize * 1.18;
  const half = baseSize / 2;
  const shHalf = shadowSize / 2;

  useEffect(() => {
    if (!artUrl) {
      setImg(null);
      return;
    }
    let dead = false;
    const el = new Image();
    if (!artUrl.startsWith("blob:") && !artUrl.startsWith("data:")) el.crossOrigin = "anonymous";
    el.onload = () => { if (!dead) setImg(el); };
    el.src = artUrl;
    return () => { dead = true; };
  }, [artUrl]);

  useEffect(() => {
    if (!spinRef.current) return;
    drawVinylDisc(spinRef.current, transfer.title, transfer.artist, img, transfer.targetSize);
  }, [transfer.id, transfer.title, transfer.artist, transfer.targetSize, img]);

  useEffect(() => {
    landedRef.current = false;
    spinRadRef.current = 0;
    const start = performance.now();
    let prev = start;
    let raf = 0;

    const o0 = transferRef.current.origin;
    const rOrigin = o0.size / 2;
    const rightEdge = o0.slotRightX ?? o0.x + rOrigin;
    const projLeft = (deg: number) => {
      const rad = (deg * Math.PI) / 180;
      return rOrigin * Math.cos(rad) * (900 / (900 + rOrigin * Math.sin(rad)));
    };
    const projRight = (deg: number) => {
      const rad = (deg * Math.PI) / 180;
      return rOrigin * Math.cos(rad) * (900 / (900 - rOrigin * Math.sin(rad)));
    };
    // Pull out the right (+X) sleeve mouth and tilt around Y if near the right edge of the window
    let pullTilt = 46;
    let pullEndX = rightEdge + projLeft(pullTilt) + 4;
    if (pullEndX + projRight(pullTilt) > window.innerWidth - 14) {
      pullTilt = 64;
      const desired = rightEdge + projLeft(pullTilt) + 2;
      const maxInside = window.innerWidth - projRight(pullTilt) - 10;
      pullEndX = Math.max(o0.x + 28, Math.min(maxInside, desired));
    }
    const initClipLeft = Math.max(0, rightEdge);

    const frame = (now: number) => {
      const tr = transferRef.current;
      const dt = Math.min(0.05, (now - prev) / 1000);
      prev = now;
      const elapsed = now - start;

      const wrap = discWrapRef.current;
      const disc = spinRef.current;
      const sh = shadowRef.current;
      const mask = maskRef.current;
      if (!wrap || !disc || !sh || !mask) {
        raf = requestAnimationFrame(frame);
        return;
      }

      const o = tr.origin;
      let cx = o.x, cy = o.y, size = o.size, rotY = 0, lift = 0, shadowAlpha = 0;

      if (elapsed < PULL_MS) {
        const e = easeOutCubic(Math.min(1, elapsed / PULL_MS));
        cx = o.x + (pullEndX - o.x) * e;
        rotY = pullTilt * e;
        mask.style.clipPath = `inset(0px 0px 0px ${initClipLeft}px)`;
      } else if (elapsed < PULL_MS + ARC_MS) {
        const p = Math.min(1, (elapsed - PULL_MS) / ARC_MS);
        const e = easeInOutCubic(p);
        const p0x = pullEndX, p0y = o.y, p2x = tr.targetX, p2y = tr.targetY;
        const cpx = (p0x + p2x) * 0.5 + 48;
        const cpy = Math.min(p0y, p2y) - 64;
        const omt = 1 - e;
        cx = omt * omt * p0x + 2 * omt * e * cpx + e * e * p2x;
        cy = omt * omt * p0y + 2 * omt * e * cpy + e * e * p2y;
        size = o.size + (tr.targetSize - o.size) * e;
        rotY = pullTilt * (1 - easeOutCubic(Math.min(1, p / 0.65)));
        lift = Math.sin(p * Math.PI);
        spinRadRef.current += (0.7 + (RPM - 0.7) * e) * dt;
        mask.style.clipPath = "none";
        shadowAlpha = 0.46 * lift;
      } else {
        cx = tr.targetX;
        cy = tr.targetY;
        size = tr.targetSize;
        spinRadRef.current += RPM * dt;
        mask.style.clipPath = "none";
        if (!landedRef.current) {
          landedRef.current = true;
          spinRefObj.current.current.angle = spinRadRef.current;
          spinRefObj.current.current.speed = RPM;
          onLandRef.current(tr.id, tr.itemId, tr.trackIdx);
        }
      }

      const drawnSize = size * (1 + 0.06 * lift);
      const sc = drawnSize / tr.targetSize;
      const bHalf = tr.targetSize / 2;
      const sHalf = (tr.targetSize * 1.18) / 2;

      wrap.style.transform = `translate3d(${cx - bHalf}px, ${cy - bHalf}px, 0) perspective(900px) rotateY(${rotY}deg) scale(${sc})`;
      disc.style.transform = `rotate(${(spinRadRef.current * 180) / Math.PI}deg)`;
      sh.style.opacity = String(shadowAlpha);
      sh.style.transform = `translate3d(${cx - sHalf + 3 + 22 * lift}px, ${cy - sHalf + 4 + 30 * lift}px, 0) perspective(900px) rotateY(${rotY}deg) scale(${sc * (0.97 + 0.08 * lift)})`;

      raf = requestAnimationFrame(frame);
    };

    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [transfer.id]);

  const initSc = transfer.origin.size / baseSize;
  const initClipLeft = Math.max(0, transfer.origin.slotRightX ?? transfer.origin.x + transfer.origin.size / 2);
  const initClip = `inset(0px 0px 0px ${initClipLeft}px)`;

  return (
    <div className={"fly-layer" + (transfer.phase === "fade" ? " fade" : "")}>
      <div ref={maskRef} className="fly-mask" style={{ clipPath: initClip }}>
        <div
          ref={shadowRef}
          className="fly-shadow"
          style={{ width: shadowSize, height: shadowSize, opacity: 0, transform: `translate3d(${transfer.origin.x - shHalf}px, ${transfer.origin.y - shHalf}px, 0) scale(${initSc})` }}
        />
        <div
          ref={discWrapRef}
          className="fly-disc-wrap"
          style={{ width: baseSize, height: baseSize, transform: `translate3d(${transfer.origin.x - half}px, ${transfer.origin.y - half}px, 0) scale(${initSc})` }}
        >
          <canvas ref={spinRef} className="fly-disc" />
          <div className="fly-sheen" />
        </div>
      </div>
    </div>
  );
}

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
    return () => { clearTimeout(t); clearInterval(id); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ch]);
  return (
    <span className={"cell" + (shown === " " ? " blank" : "")}><b key={k}>{shown}</b></span>
  );
}

function Flap({ text, base = 0, min = 5 }: { text: string; base?: number; min?: number }) {
  const t = (text.length > FLAP_MAX ? text.slice(0, FLAP_MAX - 1) + "…" : text).toUpperCase();
  const len = Math.max(min, [...t].length);
  const cs = [...t];
  return (
    <div className="flap">
      {Array.from({ length: len }, (_, i) => <Cell key={i} ch={cs[i] ?? " "} delay={base + i * 35} />)}
    </div>
  );
}

function Instruments(p: {
  audio: HTMLAudioElement;
  graph: React.MutableRefObject<Graph | null>;
  spin: React.MutableRefObject<Spin>;
  bandFracs: number[];
  trackStartFrac: number;
  trackSpanFrac: number;
  releaseTotalDur: number;
  onSeekReleaseFrac: (frac: number) => void;
  R: number; w: number; h: number; s: number;
}) {
  const { audio, graph, spin, bandFracs, trackStartFrac, trackSpanFrac, releaseTotalDur, onSeekReleaseFrac, R, w, h, s } = p;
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
      const d = (devicePixelRatio || 1) * sRef.current;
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
  const trackFrac = dur ? Math.min(1, el / dur) : 0;
  const globalFrac = trackStartFrac + trackFrac * trackSpanFrac;
  const boundaryTicks = useMemo(
    () => new Set(bandFracs.map((f) => Math.round(f * 120) % 120)),
    [bandFracs]
  );

  const cx = w / 2, cy = h / 2, r0 = R + 22;
  const seek = (e: React.PointerEvent) => {
    if (!releaseTotalDur && !dur) return;
    const a = Math.atan2(e.clientY - cy, e.clientX - cx) + Math.PI / 2;
    const f = (((a / (2 * Math.PI)) % 1) + 1) % 1;
    onSeekReleaseFrac(f);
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
          const isBoundary = boundaryTicks.has(i);
          const pos = i / 120;
          const isPlayedTrack = pos < trackStartFrac;
          const isCurrentProgress = pos >= trackStartFrac && pos < globalFrac;
          const stroke = isCurrentProgress ? "#ff4f1f" : "#171716";
          const strokeOpacity = isCurrentProgress ? 1 : isPlayedTrack ? 0.85 : isBoundary ? 0.9 : major ? 0.55 : 0.28;
          const len = isBoundary ? 18 : major ? 14 : 7;

          return (
            <line
              key={i}
              x1={cx} y1={cy - r0} x2={cx} y2={cy - r0 - len}
              transform={`rotate(${(i / 120) * 360} ${cx} ${cy})`}
              stroke={stroke}
              strokeOpacity={strokeOpacity}
              strokeWidth={isBoundary ? 2.5 : major ? 2 : 1.5}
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

export default function App() {
  const [lib, setLib] = useState<Track[]>([]);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [idx, setIdx] = useState(0);
  const [trackIdx, setTrackIdx] = useState(0);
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
  const [transfer, setTransfer] = useState<Transfer | null>(null);
  const [sceneHoldNull, setSceneHoldNull] = useState(false);
  const [pendingItemId, setPendingItemId] = useState<string | null>(null);
  const [instantSeatKey, setInstantSeatKey] = useState<string | null>(null);
  const [inspected, setInspected] = useState<InspectedTarget | null>(null);
  const [inspectPhase, setInspectPhase] = useState<InspectPhase>("closed");
  const [sourceHidden, setSourceHidden] = useState(false);
  const [extractReq, setExtractReq] = useState<ExtractRequest | null>(null);
  const [queueLaunch, setQueueLaunch] = useState<QueueLaunch | null>(null);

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
  const curItemRef = useRef<QueueItem | undefined>(undefined);
  const curTrackRef = useRef<Track | undefined>(undefined);
  const queueRef = useRef<QueueItem[]>([]);
  const viewRef = useRef<"listen" | "library">(view);
  const inspectedRef = useRef<InspectedTarget | null>(null);
  const trayOriginGetterRef = useRef<OriginGetter | null>(null);
  const railOriginGetterRef = useRef<OriginGetter | null>(null);
  const albumOriginGetterRef = useRef<OriginGetter | null>(null);
  const pendingTrackIdxRef = useRef<number>(0);
  const pendingSeekSecRef = useRef<number | null>(null);
  const transferRef = useRef<Transfer | null>(null);
  const transferSeq = useRef(0);
  const extractSeqRef = useRef(0);
  const queueLaunchSeqRef = useRef(0);
  const landFallbackTimer = useRef(0);
  const fadeRemoveTimer = useRef(0);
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

  const info = (t: Track) => {
    const m = metaRef.current[t.key] || {};
    return { title: m.title ?? t.title, artist: m.artist ?? t.artist, feat: m.feat ?? t.feat };
  };
  const ci = cur ? info(cur) : null;
  const liveFrac = audio.duration ? Math.min(1, audio.currentTime / audio.duration) : 0;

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
    try { localStorage.setItem("vivarium.meta", JSON.stringify(meta)); } catch {  }
  }, [meta]);
  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(""), 4000);
    return () => clearTimeout(t);
  }, [note]);
  useEffect(() => () => {
    clearTimeout(landFallbackTimer.current);
    clearTimeout(fadeRemoveTimer.current);
  }, []);

  const loadAudioFile = async (t: Track, seekSec: number | null = null) => {
    const token = ++seatToken.current;
    try {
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
    audio.pause();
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
    cancelTransfer();
    if (!curItem) return;
    if (repeat === "one" && cur) {
      audio.currentTime = 0;
      audio.play().catch(() => {});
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
      audio.currentTime = 0;
    }
  };
  const prev = () => {
    cancelTransfer();
    if (!curItem) return;
    if (audio.currentTime > 3) {
      audio.currentTime = 0;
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
      audio.currentTime = 0;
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
          if (audio.duration) audio.currentTime = Math.min(audio.duration, clamped);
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
    audio.pause();
  }, [curItem?.id, nonce, audio]);
  useEffect(() => {
    audio.onended = () => next();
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
    } catch {  } finally {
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const albums = useMemo<AlbumGroup[]>(() => {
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

  useEffect(() => {
    if (view !== "library") return;
    let dead = false;
    (async () => {
      for (const a of albums) {
        if (dead) return;
        const t = a.tracks[0];
        if (t && !artsRef.current[t.key]) {
          await ensureArt(t, true);
          await new Promise((r) => setTimeout(r, 300));
        }
      }
    })();
    return () => { dead = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
    audio.pause();
    const item = makeReleaseItem(a);
    queueRef.current = [item];
    setQueue([item]);
    setIdx(0);
    setTrackIdx(Math.max(0, Math.min(a.tracks.length - 1, startTrackIdx)));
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
    setSourceHidden(false);
    setInspected(null);
    setInspectPhase("closed");
    setLib(tracks);

    const groups = new Map<string, Track[]>();
    tracks.forEach((t) => {
      const k = t.album || t.folder || "Loose tracks";
      const arr = groups.get(k) || [];
      arr.push(t);
      groups.set(k, arr);
    });
    const firstEntry = [...groups][0];
    if (firstEntry) startAlbum({ name: firstEntry[0], tracks: firstEntry[1] });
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
        audio.play().catch(() => {});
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

  const handleInspectPhaseChange = useCallback((phase: InspectPhase) => {
    setInspectPhase(phase);
  }, []);

  const handleInspectSourceHidden = useCallback((hidden: boolean) => {
    setSourceHidden(hidden);
  }, []);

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
    const getter = viewRef.current === "library" ? railOriginGetterRef.current : trayOriginGetterRef.current;
    return getter?.(target.id) ?? target.origin ?? null;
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inspected, inspectedAlbum, inspectedQueueItem, inspectedQueueIdx, queue, idx, safeTrackIdx, curItem?.id, arts, meta]);

  const handleInspectPlay = (requestedTrackIdx = 0) => {
    if (!inspected) return;
    if (inspected.source === "library") {
      if (!inspectedAlbum) return;
      setSourceHidden(false);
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
      if (view === "library") setView("listen");
    } else if (qIdx === idx) {
      jump(qIdx, tIdx);
      if (view === "library") setView("listen");
    } else if (view === "listen" && tray && !prefersReducedMotion()) {
      handleExtractStart(qIdx, tIdx);
      setExtractReq({ id: it.id, seq: ++extractSeqRef.current });
    } else {
      jump(qIdx, tIdx);
      if (view === "library") setView("listen");
    }
  };

  const handleInspectQueueAction = (mode: "next" | "end") => {
    if (!inspectedAlbum) return;
    const ids = mode === "next" ? playAlbumNext(inspectedAlbum) : addAlbum(inspectedAlbum);
    setSourceHidden(false);
    setInspected(null);
    setInspectPhase("closed");
    if (ids.length && view === "library") {
      setQueueLaunch({ seq: ++queueLaunchSeqRef.current, albumName: inspectedAlbum.name, ids });
    }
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
    if (e.code === "Space") { e.preventDefault(); toggle(); }
    else if (e.code === "ArrowRight") e.shiftKey ? next() : (audio.currentTime += 5);
    else if (e.code === "ArrowLeft") e.shiftKey ? prev() : (audio.currentTime -= 5);
    else if (!inspectedRef.current && e.key === "q") setTray((t) => !t);
    else if (!inspectedRef.current && e.key === "l") setView((v) => (v === "listen" ? "library" : "listen"));
  };
  useEffect(() => {
    const f = (e: KeyboardEvent) => keys.current(e);
    addEventListener("keydown", f);
    return () => removeEventListener("keydown", f);
  }, []);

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
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queue, idx, safeTrackIdx, meta]
  );

  const shownTitle = ci?.title ?? "";
  const pendingItem = pendingItemId ? queue.find((it) => it.id === pendingItemId) ?? null : null;
  const sceneTrackKey = sceneHoldNull || !curItem ? null : curItem.id + ":" + nonce;
  const sceneArt = pendingItem ? arts[pendingItem.artKey] ?? null : curItem ? arts[curItem.artKey] ?? null : null;
  const sceneArtist = pendingItem ? (pendingItem.tracks[0] ? info(pendingItem.tracks[0]).artist : "") : ci?.artist ?? "";
  const sceneTitle = pendingItem ? pendingItem.name : shownTitle;

  return (
    <div className="app" style={{ ["--R" as string]: R + "px", ["--s" as string]: scale }}>
      <input ref={fileIn} type="file" multiple hidden onChange={loadViaInput} {...({ webkitdirectory: "" } as object)} />

      <div className={"pane listen" + (view === "library" ? " away" : "") + (tray ? " tray-open" : "")}>
        <Scene
          active={view === "listen" && !bgPaused}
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
        <div className="lines" />
        <div className="frame" />
        <div className="stamp">Vivarium / DD-01 / 33.3 RPM</div>

        <div className="title">
          <Flap text={curItem ? `${String(safeTrackIdx + 1).padStart(2, "0")}/${String(curItem.tracks.length).padStart(2, "0")}` : "--/--"} />
          <Flap text={cur ? shownTitle : "no disc"} base={120} min={6} />
          {cur && shownTitle.length > FLAP_MAX && <p className="full">{shownTitle}</p>}
          <p className="album">
            {cur ? [ci!.artist, ci!.feat && `feat. ${ci!.feat}`].filter(Boolean).join("  ") || "Unknown artist" : "Load a folder to begin"}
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

        <nav className="nav">
          <button className="btn" onClick={loadFolder}>Load folder</button>
          <button className={"btn" + (tray ? " active-dot" : "")} onClick={() => setTray((t) => !t)}>Queue</button>
          <button className="btn" onClick={() => setView("library")}>Library</button>
        </nav>

        <Instruments
          audio={audio}
          graph={graph}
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
        {!cur && <button className="btn go load" onClick={loadFolder}>Load folder</button>}
        {note && <div className="note" style={{ zIndex: 50 }}>{note}</div>}

        <div className="transport">
          <button className="btn" onClick={prev}>Prev</button>
          <button className="btn go" onClick={toggle}>{playing ? "Pause" : "Play"}</button>
          <button className="btn" onClick={next}>Next</button>
        </div>

        <QueueBin
          open={tray}
          paused={bgPaused}
          items={queueSleeves}
          idx={idx}
          arts={arts}
          repeat={repeat}
          liveFrac={liveFrac}
          activeOnPlatterId={!sceneHoldNull && curItem ? curItem.id : null}
          flyingId={transfer?.itemId ?? null}
          inspectedId={inspected?.source === "queue" && view === "listen" ? inspected.id : null}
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

      <Library
        active={view === "library"}
        paused={bgPaused}
        libCount={lib.length}
        albums={albums}
        queueItems={queueSleeves}
        idx={idx}
        playing={playing}
        repeat={repeat}
        liveFrac={liveFrac}
        arts={arts}
        query={q}
        activeAlbumName={curItem?.name ?? null}
        inspectedAlbumName={inspected?.source === "library" ? inspected.albumName : null}
        inspectedQueueId={inspected?.source === "queue" && view === "library" ? inspected.id : null}
        inspectPhase={inspectPhase}
        hideInspected={sourceHidden}
        albumOriginGetterRef={albumOriginGetterRef}
        queueOriginGetterRef={railOriginGetterRef}
        queueLaunch={queueLaunch}
        fmt={fmt}
        onQueryChange={setQ}
        onBack={() => setView("listen")}
        onLoadFolder={loadFolder}
        onInspectAlbum={openInspectAlbum}
        onInspectQueue={openInspectQueue}
        onQueueSingle={queueSingle}
        onJump={jump}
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
      />
    </div>
  );
}
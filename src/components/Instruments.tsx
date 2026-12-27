import { useEffect, useMemo, useReducer, useRef } from "react";
import type { Spin } from "../scene/Scene";
import type { AudioAnalysis } from "../lib/tauri";
import StereoMeters from "./Meters";

export type AudioGraph = {
  ctx: AudioContext;
  an: AnalyserNode;
  anL: AnalyserNode;
  anR: AnalyserNode;
};

export const fmt = (s: number) => {
  if (!isFinite(s) || s < 0) s = 0;
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
};

export function Instruments(p: {
  audio: HTMLAudioElement;
  graph: React.MutableRefObject<AudioGraph | null>;
  analysis?: React.MutableRefObject<AudioAnalysis | null>;
  active?: boolean;
  scrubTick?: number;
  spin: React.MutableRefObject<Spin>;
  bandFracs: number[];
  trackStartFrac: number;
  trackSpanFrac: number;
  releaseTotalDur: number;
  onSeekReleaseFrac: (frac: number) => void;
  R: number;
  w: number;
  h: number;
  s: number;
}) {
  const {
    audio,
    graph,
    analysis,
    active = true,
    scrubTick = 0,
    bandFracs,
    trackStartFrac,
    trackSpanFrac,
    releaseTotalDur,
    onSeekReleaseFrac,
    R,
    w,
    h,
    s,
  } = p;
  void scrubTick;
  const [, tick] = useReducer((x: number) => x + 1, 0);
  const meter = useRef<HTMLCanvasElement>(null);
  const phase = useRef<HTMLCanvasElement>(null);
  const scope = useRef<HTMLCanvasElement>(null);
  const lv = useRef<number[]>(Array(16).fill(0));
  const sRef = useRef(s);
  sRef.current = s;
  const lastTick = useRef(0);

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

    const drawFrame = () => {
      if (!meter.current || !phase.current || !scope.current) return false;
      const nat = analysis?.current;
      const gr = graph.current;
      const an = gr?.an;
      const mg = fit(meter.current, 112, 168);
      const pg = fit(phase.current, 112, 112);
      const sg = fit(scope.current, 240, 64);

      const f = new Uint8Array(active && !nat && an ? an.frequencyBinCount : 0);
      const t = new Uint8Array(active && !nat && an ? an.fftSize : 0);
      const tL = new Uint8Array(active && !nat && gr ? gr.anL.fftSize : 0);
      const tR = new Uint8Array(active && !nat && gr ? gr.anR.fftSize : 0);

      if (active && !nat && an && gr) {
        an.getByteFrequencyData(f);
        an.getByteTimeDomainData(t);
        gr.anL.getByteTimeDomainData(tL);
        gr.anR.getByteTimeDomainData(tR);
      }

      let anyLit = false;
      for (let b = 0; b < 16; b++) {
        let v = 0;
        if (active) {
          if (nat) {
            v = nat.spectrum[b] ?? 0;
          } else if (an) {
            const lo = Math.floor(2 * Math.pow(350, b / 16));
            const hi = Math.max(lo + 1, Math.floor(2 * Math.pow(350, (b + 1) / 16)));
            let sum = 0;
            for (let i = lo; i < hi; i++) sum += f[i];
            v = sum / (hi - lo) / 255;
          }
        }
        lv.current[b] = Math.max(v, lv.current[b] - 0.025);
        if (lv.current[b] > 0) anyLit = true;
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

      if (active && nat && nat.wave_l.length) {
        pg.strokeStyle = "rgba(23,23,22,.75)";
        pg.lineWidth = 1;
        pg.beginPath();
        const step = Math.max(1, Math.floor(nat.wave_l.length / 256));
        for (let i = 0; i < nat.wave_l.length; i += step) {
          const l = nat.wave_l[i];
          const r = nat.wave_r[i] ?? l;
          const x = 56 + (r - l) * 38;
          const y = 56 - (r + l) * 38;
          if (i === 0) pg.moveTo(x, y);
          else pg.lineTo(x, y);
        }
        pg.stroke();
      } else if (active && gr && tL.length) {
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
      for (let x = 0; x < 240; x++) {
        let v = 0;
        if (active) {
          if (nat && nat.scope.length) {
            v = nat.scope[x] ?? 0;
          } else if (an && t.length) {
            v = (t[Math.floor((x / 240) * t.length)] - 128) / 128;
          }
        }
        sg.lineTo(x, 32 - v * 30);
      }
      sg.stroke();

      if (active) {
        const now = performance.now();
        if (now - lastTick.current >= 100) {
          lastTick.current = now;
          tick();
        }
      }

      return active || anyLit;
    };

    const loop = () => {
      if (drawFrame()) {
        raf = requestAnimationFrame(loop);
      }
    };

    loop();
    return () => cancelAnimationFrame(raf);
  }, [graph, analysis, active, s]);

  const nat = analysis?.current;
  const dur = nat ? nat.duration : (audio.duration || 0);
  const el = nat ? nat.position : (audio.currentTime || 0);
  const trackFrac = dur ? Math.min(1, el / dur) : 0;
  const globalFrac = trackStartFrac + trackFrac * trackSpanFrac;
  const boundaryTicks = useMemo(
    () => new Set(bandFracs.map((f) => Math.round(f * 120) % 120)),
    [bandFracs]
  );

  const cx = w / 2;
  const cy = h / 2;
  const r0 = R + 22;
  const seek = (e: React.PointerEvent) => {
    if (!releaseTotalDur && !dur) return;
    const a = Math.atan2(e.clientY - cy, e.clientX - cx) + Math.PI / 2;
    const f = (((a / (2 * Math.PI)) % 1) + 1) % 1;
    onSeekReleaseFrac(f);
  };

  return (
    <>
      <svg className="ring" width={w} height={h}>
        {Array.from({ length: 120 }, (_, i) => {
          const isBoundary = i === 0 || boundaryTicks.has(i);
          const pos = i / 120;
          const isPlayed = pos < globalFrac;
          const stroke = isPlayed ? "#ff4f1f" : "#171716";
          const strokeOpacity = isPlayed ? 1 : isBoundary ? 0.9 : 0.28;
          const len = isBoundary ? 18 : 7;

          return (
            <line
              key={i}
              x1={cx} y1={cy - r0} x2={cx} y2={cy - r0 - len}
              transform={`rotate(${(i / 120) * 360} ${cx} ${cy})`}
              stroke={stroke}
              strokeOpacity={strokeOpacity}
              strokeWidth={isBoundary ? 2.5 : 1.5}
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
      <StereoMeters graph={graph} analysis={analysis} active={active} s={s} />
      <div className="meters"><canvas ref={meter} style={{ width: 112, height: 168 }} /><span>Spectrum</span></div>
      <div className="phase"><canvas ref={phase} style={{ width: 112, height: 112 }} /><span>Phase (L/R)</span></div>
      <div className="scope"><canvas ref={scope} style={{ width: 240, height: 64 }} /><span>Waveform</span></div>
    </>
  );
}
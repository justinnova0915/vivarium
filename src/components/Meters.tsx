import { useEffect, useRef } from "react";
import type { AudioAnalysis } from "../lib/tauri";
import type { AudioGraph } from "./Instruments";

const WIDTH = 264;
const HEIGHT = 104;
const DIAL_W = 122;
const DIAL_GAP = 20;

// Tighter sweep so nothing ever clips at the edges
const START_ANG = Math.PI * 1.24;
const END_ANG = Math.PI * 1.76;
const SWEEP = END_ANG - START_ANG;

const TICKS: Array<{ label: string; pos: number; hot?: boolean; major?: boolean }> = [
  { label: "-20", pos: 0.0, major: true },
  { label: "-10", pos: 0.28, major: true },
  { label: "-7", pos: 0.44 },
  { label: "-5", pos: 0.56 },
  { label: "-3", pos: 0.68, hot: true, major: true },
  { label: "0", pos: 0.84, hot: true, major: true },
  { label: "+3", pos: 1.0, hot: true, major: true },
];

function drawDialBg(g: CanvasRenderingContext2D, ox: number, label: string) {
  const cx = ox + DIAL_W / 2;
  const cy = 96; // pivot sits cleanly above bottom edge
  const rArc = 66;
  const hotPos = 0.68;
  const hotAng = START_ANG + hotPos * SWEEP;

  // Base arc (-20 to -3)
  g.lineWidth = 1.25;
  g.strokeStyle = "rgba(23,23,22,.28)";
  g.beginPath();
  g.arc(cx, cy, rArc, START_ANG, hotAng);
  g.stroke();

  // Hot / red-zone arc (-3 to +3)
  g.lineWidth = 2;
  g.strokeStyle = "#ff4f1f";
  g.beginPath();
  g.arc(cx, cy, rArc, hotAng, END_ANG);
  g.stroke();

  // Ticks & labels (placed outside the arc so needle never overlaps them)
  g.font = '500 7.5px "JetBrains Mono", ui-monospace, monospace';
  g.textAlign = "center";
  g.textBaseline = "middle";

  for (const t of TICKS) {
    const a = START_ANG + t.pos * SWEEP;
    const rIn = rArc - (t.major ? 4 : 2.5);
    const rOut = rArc + (t.major ? 3.5 : 2);
    g.strokeStyle = t.hot ? "#ff4f1f" : "rgba(23,23,22,.65)";
    g.lineWidth = t.major ? 1.25 : 1;
    g.beginPath();
    g.moveTo(cx + Math.cos(a) * rIn, cy + Math.sin(a) * rIn);
    g.lineTo(cx + Math.cos(a) * rOut, cy + Math.sin(a) * rOut);
    g.stroke();

    if (t.major || t.label === "-5") {
      const rTxt = rArc + 12;
      g.fillStyle = t.hot ? "#ff4f1f" : "rgba(23,23,22,.55)";
      g.fillText(t.label, cx + Math.cos(a) * rTxt, cy + Math.sin(a) * rTxt);
    }
  }

  // Subtle bottom hairline rule + channel label tucked right beside the pivot
  g.strokeStyle = "rgba(23,23,22,.14)";
  g.lineWidth = 1;
  g.beginPath();
  g.moveTo(ox + 8, cy - 1);
  g.lineTo(ox + DIAL_W - 8, cy - 1);
  g.stroke();

  g.fillStyle = "rgba(23,23,22,.55)";
  g.font = '600 9px "JetBrains Mono", ui-monospace, monospace';
  g.textAlign = "left";
  g.textBaseline = "bottom";
  g.fillText(label, ox + 8, cy - 6);
}

function drawNeedle(
  g: CanvasRenderingContext2D,
  ox: number,
  level: number,
  peak: number
) {
  const cx = ox + DIAL_W / 2;
  const cy = 96;
  const rArc = 66;
  const rNeedle = 61; // stops cleanly just inside the arc
  const hotPos = 0.68;

  // Peak-hold tick on the arc
  if (peak > 0.02) {
    const pa = START_ANG + peak * SWEEP;
    g.strokeStyle = "#ff4f1f";
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(cx + Math.cos(pa) * (rArc - 4), cy + Math.sin(pa) * (rArc - 4));
    g.lineTo(cx + Math.cos(pa) * (rArc + 4), cy + Math.sin(pa) * (rArc + 4));
    g.stroke();
  }

  // Needle
  const na = START_ANG + level * SWEEP;
  g.strokeStyle = level >= hotPos ? "#ff4f1f" : "#171716";
  g.lineWidth = 1.5;
  g.beginPath();
  g.moveTo(cx, cy - 1);
  g.lineTo(cx + Math.cos(na) * rNeedle, cy + Math.sin(na) * rNeedle);
  g.stroke();

  // Clean pivot dot
  g.fillStyle = "#171716";
  g.beginPath();
  g.arc(cx, cy - 1, 2.5, 0, Math.PI * 2);
  g.fill();
}

export default function StereoMeters({
  graph,
  analysis,
  active = true,
  s,
}: {
  graph: React.MutableRefObject<AudioGraph | null>;
  analysis?: React.MutableRefObject<AudioAnalysis | null>;
  active?: boolean;
  s: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const bgCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const bgKeyRef = useRef("");
  const sRef = useRef(s);
  sRef.current = s;

  const lvL = useRef(0);
  const lvR = useRef(0);
  const pkL = useRef(0);
  const pkR = useRef(0);
  const holdL = useRef(0);
  const holdR = useRef(0);
  const tLBuf = useRef(new Uint8Array(0));
  const tRBuf = useRef(new Uint8Array(0));

  useEffect(() => {
    let raf = 0;

    const rms = (arr: Uint8Array) => {
      if (!arr.length) return 0;
      let sum = 0;
      for (let i = 0; i < arr.length; i++) {
        const v = (arr[i] - 128) / 128;
        sum += v * v;
      }
      return Math.sqrt(sum / arr.length);
    };

    const toMeterPos = (amp: number) => {
      if (amp < 0.0005) return 0;
      const db = 20 * Math.log10(amp);
      return Math.max(0, Math.min(1, (db + 24) / 27));
    };

    const drawFrame = () => {
      const c = canvasRef.current;
      if (!c) return false;
      const d = (devicePixelRatio || 1) * sRef.current;
      const cw = Math.round(WIDTH * d);
      const ch = Math.round(HEIGHT * d);
      if (c.width !== cw || c.height !== ch) {
        c.width = cw;
        c.height = ch;
      }

      const bgKey = `${cw}x${ch}`;
      if (!bgCanvasRef.current || bgKeyRef.current !== bgKey) {
        const bg = document.createElement("canvas");
        bg.width = cw;
        bg.height = ch;
        const bgg = bg.getContext("2d")!;
        bgg.setTransform(d, 0, 0, d, 0, 0);
        drawDialBg(bgg, 0, "L");
        drawDialBg(bgg, DIAL_W + DIAL_GAP, "R");
        bgCanvasRef.current = bg;
        bgKeyRef.current = bgKey;
      }

      const g = c.getContext("2d")!;
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, cw, ch);
      g.drawImage(bgCanvasRef.current, 0, 0);
      g.setTransform(d, 0, 0, d, 0, 0);

      const nat = analysis?.current;
      const gr = graph.current;
      let targetL = 0;
      let targetR = 0;

      if (active) {
        if (nat) {
          targetL = toMeterPos(nat.level_l * 1.414);
          targetR = toMeterPos(nat.level_r * 1.414);
        } else if (gr) {
          if (tLBuf.current.length !== gr.anL.fftSize) tLBuf.current = new Uint8Array(gr.anL.fftSize);
          if (tRBuf.current.length !== gr.anR.fftSize) tRBuf.current = new Uint8Array(gr.anR.fftSize);
          gr.anL.getByteTimeDomainData(tLBuf.current);
          gr.anR.getByteTimeDomainData(tRBuf.current);
          targetL = toMeterPos(rms(tLBuf.current) * 1.414);
          targetR = toMeterPos(rms(tRBuf.current) * 1.414);
        }
      }

      lvL.current += (targetL - lvL.current) * (targetL > lvL.current ? 0.35 : 0.12);
      lvR.current += (targetR - lvR.current) * (targetR > lvR.current ? 0.35 : 0.12);
      if (!active && lvL.current < 0.002) lvL.current = 0;
      if (!active && lvR.current < 0.002) lvR.current = 0;

      const now = performance.now();
      if (lvL.current >= pkL.current) {
        pkL.current = lvL.current;
        holdL.current = now + 700;
      } else if (now > holdL.current) {
        pkL.current = Math.max(0, pkL.current - 0.012);
      }

      if (lvR.current >= pkR.current) {
        pkR.current = lvR.current;
        holdR.current = now + 700;
      } else if (now > holdR.current) {
        pkR.current = Math.max(0, pkR.current - 0.012);
      }

      drawNeedle(g, 0, lvL.current, pkL.current);
      drawNeedle(g, DIAL_W + DIAL_GAP, lvR.current, pkR.current);

      return active || lvL.current > 0 || lvR.current > 0 || pkL.current > 0 || pkR.current > 0;
    };

    const loop = () => {
      if (drawFrame()) {
        raf = requestAnimationFrame(loop);
      }
    };

    loop();
    return () => cancelAnimationFrame(raf);
  }, [graph, analysis, active, s]);

  return (
    <div className="read stereo-meters">
      <canvas ref={canvasRef} style={{ width: WIDTH, height: HEIGHT }} />
    </div>
  );
}
import * as THREE from "three";

export const FONT_STACK = `'Helvetica Neue', Helvetica, 'Yu Gothic UI', 'Meiryo', Arial, sans-serif`;
export const TWO_PI = Math.PI * 2;

const MAX_IMG_CACHE = 48;
const imgCache = new Map<string, HTMLImageElement>();

export const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
export const easeOutQuart = (t: number) => 1 - Math.pow(1 - t, 4);
export const easeInOutCubic = (t: number) =>
  t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

export const prefersReducedMotion = () =>
  typeof window !== "undefined" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export function registerImage(url: string | null | undefined, el: HTMLImageElement | null) {
  if (!url || !el || !el.complete || el.naturalWidth <= 0) return;
  if (imgCache.has(url)) imgCache.delete(url);
  imgCache.set(url, el);
  if (imgCache.size > MAX_IMG_CACHE) {
    const oldest = imgCache.keys().next().value;
    if (oldest !== undefined) imgCache.delete(oldest);
  }
}

export function getCachedImage(url: string | null | undefined) {
  if (!url) return null;
  const hit = imgCache.get(url);
  return hit && hit.complete && hit.naturalWidth > 0 ? hit : null;
}

export function trimText(g: CanvasRenderingContext2D, text: string, maxW: number) {
  if (g.measureText(text).width <= maxW) return text;
  let s = text;
  while (s.length > 1 && g.measureText(s + "…").width > maxW) s = s.slice(0, -1);
  return s + "…";
}

export function drawCroppedArt(
  g: CanvasRenderingContext2D,
  img: HTMLImageElement | null,
  fallbackTitle: string,
  size: number,
  opts?: { x?: number; y?: number; font?: string; yOffset?: number; alpha?: number }
) {
  const x = opts?.x ?? 0;
  const y = opts?.y ?? 0;
  const font = opts?.font ?? FONT_STACK;
  const yOffset = opts?.yOffset ?? 0;
  const alpha = opts?.alpha ?? 0.14;

  g.fillStyle = "#d6d5d0";
  g.fillRect(x, y, size, size);
  if (img && img.naturalWidth > 0) {
    const ir = img.naturalWidth / img.naturalHeight;
    let sx = 0;
    let sy = 0;
    let sw = img.naturalWidth;
    let sh = img.naturalHeight;
    if (ir > 1) {
      sw = img.naturalHeight;
      sx = (img.naturalWidth - sw) / 2;
    } else if (ir < 1) {
      sh = img.naturalWidth;
      sy = (img.naturalHeight - sh) / 2;
    }
    g.drawImage(img, sx, sy, sw, sh, x, y, size, size);
  } else {
    g.fillStyle = `rgba(23,23,22,${alpha})`;
    g.font = `700 ${Math.round(size * 0.24)}px ${font}`;
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText((fallbackTitle || "").slice(0, 2).toUpperCase(), x + size / 2, y + size / 2 + yOffset);
  }
}

export function drawArcText(
  g: CanvasRenderingContext2D,
  text: string,
  cx: number,
  cy: number,
  r: number,
  mid: number,
  bottom: boolean
) {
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

export function drawGrooveCanvas(
  c: HTMLCanvasElement,
  bandFracs: number[],
  opts?: { size?: number; rIn?: number; rOut?: number; bg?: string; bandAlpha?: number; rim?: boolean }
) {
  const S = opts?.size ?? 1024;
  const rIn = opts?.rIn ?? 186;
  const rOut = opts?.rOut ?? 500;
  const span = rOut - rIn;
  if (c.width !== S || c.height !== S) {
    c.width = S;
    c.height = S;
  }
  const g = c.getContext("2d")!;
  g.fillStyle = opts?.bg ?? "#101010";
  g.fillRect(0, 0, S, S);
  for (let r = rIn; r < rOut; r += 2.2) {
    const h = Math.abs(Math.sin(r * 12.9898) * 43758.5453) % 1;
    g.strokeStyle = `rgba(255,255,255,${0.025 + 0.042 * h})`;
    g.lineWidth = 1;
    g.beginPath();
    g.arc(S / 2, S / 2, r, 0, TWO_PI);
    g.stroke();
  }
  if (bandFracs.length > 0) {
    g.strokeStyle = `rgba(0,0,0,${opts?.bandAlpha ?? 0.9})`;
    g.lineWidth = 5;
    for (const f of bandFracs) {
      if (f <= 0 || f >= 1) continue;
      g.beginPath();
      g.arc(S / 2, S / 2, rOut - f * span, 0, TWO_PI);
      g.stroke();
    }
  }
  if (opts?.rim) {
    g.strokeStyle = "rgba(255,255,255,0.12)";
    g.lineWidth = 3;
    g.beginPath();
    g.arc(S / 2, S / 2, 508, 0, TWO_PI);
    g.stroke();
  }
}

export function makeSheenTex(peakA = 0.5, secondPeakA = peakA) {
  const S = 512;
  const c = document.createElement("canvas");
  c.width = c.height = S;
  const g = c.getContext("2d")!;
  const k = g.createConicGradient(0, S / 2, S / 2);
  const stops: [number, number][] = [
    [0, 0], [0.08, peakA], [0.16, 0],
    [0.5, 0], [0.58, secondPeakA], [0.66, 0], [1, 0],
  ];
  stops.forEach(([p, a]) => k.addColorStop(p, `rgba(255,255,255,${a})`));
  g.fillStyle = k;
  g.fillRect(0, 0, S, S);
  return new THREE.CanvasTexture(c);
}

export function drawLabelCanvas(
  c: HTMLCanvasElement,
  img: HTMLImageElement | null,
  title: string,
  artist: string,
  opts?: { size?: number; spindleR?: number; spindleColor?: string; border?: boolean; font?: string }
) {
  const S = opts?.size ?? 512;
  const font = opts?.font ?? "'Helvetica Neue', Arial, sans-serif";
  if (c.width !== S || c.height !== S) {
    c.width = S;
    c.height = S;
  }
  const g = c.getContext("2d")!;
  if (img && img.naturalWidth > 0) {
    drawCroppedArt(g, img, title, S, { font });
  } else {
    g.fillStyle = "#ecebe6";
    g.fillRect(0, 0, S, S);
    g.fillStyle = "#171716";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.font = `${opts?.border ? 700 : 600} 30px ${font}`;
    drawArcText(g, title || "", S / 2, S / 2, opts?.border ? 188 : 190, -Math.PI / 2, false);
    if (artist) {
      g.font = `400 ${opts?.border ? 24 : 26}px ${font}`;
      drawArcText(g, artist, S / 2, S / 2, opts?.border ? 188 : 190, Math.PI / 2, true);
    }
  }
  if (opts?.border) {
    g.strokeStyle = "rgba(23,23,22,0.55)";
    g.lineWidth = 4;
    g.beginPath();
    g.arc(S / 2, S / 2, S / 2 - 2, 0, TWO_PI);
    g.stroke();
  }
  if (opts?.spindleR) {
    g.fillStyle = opts.spindleColor ?? "#e8e7e3";
    g.beginPath();
    g.arc(S / 2, S / 2, opts.spindleR, 0, TWO_PI);
    g.fill();
    if (opts.border) {
      g.strokeStyle = "rgba(23,23,22,0.4)";
      g.lineWidth = 2;
      g.stroke();
    }
  }
}

export function drawVinylDisc(
  c: HTMLCanvasElement,
  title: string,
  artist: string,
  img: HTMLImageElement | null,
  targetSize: number
) {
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
  g.arc(cx, cy, cx, 0, TWO_PI);
  g.fill();

  for (let r = 190; r < 500; r += 2.2) {
    const h = Math.abs(Math.sin(r * 12.9898) * 43758.5453) % 1;
    g.strokeStyle = `rgba(255,255,255,${0.025 + 0.04 * h})`;
    g.lineWidth = 1;
    g.beginPath();
    g.arc(cx, cy, r * grooveScale, 0, TWO_PI);
    g.stroke();
  }

  g.strokeStyle = "#2a2a2a";
  g.lineWidth = cx * (0.995 - 0.982);
  g.beginPath();
  g.arc(cx, cy, cx * ((0.995 + 0.982) / 2), 0, TWO_PI);
  g.stroke();

  g.save();
  g.beginPath();
  g.arc(cx, cy, labelR, 0, TWO_PI);
  g.clip();
  if (img && img.naturalWidth > 0) {
    drawCroppedArt(g, img, title, labelR * 2, { x: cx - labelR, y: cy - labelR });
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
  g.arc(cx, cy, spindleR, 0, TWO_PI);
  g.fill();
}

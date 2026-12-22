import { Canvas, useFrame, useThree } from "@react-three/fiber";
import type { ThreeEvent } from "@react-three/fiber";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import "./Inspect.css";

export type InspectTrack = {
  id: string;
  key: string;
  title: string;
  artist: string;
  duration: number;
};

export type OccluderBox = {
  x: number;
  y: number;
  z: number;
  w: number;
  h: number;
  d: number;
  rotX: number;
};

export type InspectOrigin = {
  x: number;
  y: number;
  size: number;
  rotX?: number;
  vpX?: number;
  vpY?: number;
  camDistPx?: number;
  unitPx?: number;
  slotX?: number;
  slotY?: number;
  slotZ?: number;
  slotW?: number;
  occluders?: OccluderBox[];
};

export type InspectItem = {
  source: "library" | "queue";
  title: string;
  artist: string;
  kind: "release" | "single";
  duration: number;
  art: string | null;
  tracks: InspectTrack[];
  isCurrent?: boolean;
  activeTrackIdx?: number;
  inQueue?: boolean;
};

export type InspectPhase = "closed" | "enter" | "idle" | "exit";

type Props = {
  item: InspectItem | null;
  origin?: InspectOrigin | null;
  getOrigin?: () => InspectOrigin | null;
  onPhaseChange?: (phase: InspectPhase) => void;
  onSourceHidden?: (hidden: boolean) => void;
  fmt: (s: number) => string;
  onClose: () => void;
  onPlay: (trackIdx?: number) => void;
  onPlayNext?: () => void;
  onAddQueue?: () => void;
  onPlayTrackNext?: (track: InspectTrack) => void;
  onAddTrackQueue?: (track: InspectTrack) => void;
  onRemove?: () => void;
};

// Hollow 3D jacket world geometry (right edge +X stays open for the record)
const J = 280;
const CARD_T = 1.4;
const CAVITY = 3.2;
const WALL = 2.6;
const DISC_R = 131;
const DISC_T = 1.6;

// Disc horizontal slide offsets along +X inside the open-right jacket cavity
const DISC_TUCKED = -4;
const DISC_REST = 28;
const DISC_HOVER_PEEK = 54;
const DISC_OUT = 196;
const DISC_MAX = 220;
const DISC_SNAP_MID = 110;

// Camera FOV matches queue.tsx (28°) at resting inspection distance
const INSPECT_FOV = 28;
const MAX_OCCLUDERS = 8;
const OCCLUDER_INDICES = Array.from({ length: MAX_OCCLUDERS }, (_, i) => i);

// Wall-clock flight timing (monotonic, zero Z overshoot, zero twist)
const ENTER_MS = 380;
const EXIT_MS = 320;
const REST_Y = 20;
const MAX_SCRIM_ALPHA = 0.94;
const MAX_SHADOW_ALPHA = 0.14;
const IMG_WAIT_FALLBACK_MS = 70;

// 1024x1024 liner card back-cover metrics
const TEX = 1024;
const HEAD_H = 160;
const LIST_TOP = 176;
const LIST_BOTTOM = 974;
const LIST_VIEW_H = LIST_BOTTOM - LIST_TOP;
const ROW_H = 68;

const BTN_PLAY = { x: 724, w: 86, label: "PLAY" };
const BTN_NEXT = { x: 820, w: 82, label: "NEXT" };
const BTN_ADD = { x: 912, w: 68, label: "+Q" };

const FONT_STACK = `'Helvetica Neue', Helvetica, 'Yu Gothic UI', 'Meiryo', Arial, sans-serif`;
const NO_RAYCAST = () => null;
const TWO_PI = Math.PI * 2;

const EMPTY_ITEM: InspectItem = {
  source: "library",
  title: "",
  artist: "",
  kind: "release",
  duration: 0,
  art: null,
  tracks: [],
};

// Shared decoded image cache populated by Library, QueueBin, and Inspect so opens paint on frame 0
const MAX_IMG_CACHE = 48;
const imgCache = new Map<string, HTMLImageElement>();

export function registerImage(url: string | null | undefined, el: HTMLImageElement | null) {
  if (!url || !el || !el.complete || el.naturalWidth <= 0) return;
  if (imgCache.has(url)) imgCache.delete(url);
  imgCache.set(url, el);
  if (imgCache.size > MAX_IMG_CACHE) {
    const oldest = imgCache.keys().next().value;
    if (oldest !== undefined) imgCache.delete(oldest);
  }
}

function getCachedImage(url: string | null | undefined) {
  if (!url) return null;
  const hit = imgCache.get(url);
  return hit && hit.complete && hit.naturalWidth > 0 ? hit : null;
}

const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
const easeOutQuart = (t: number) => 1 - Math.pow(1 - t, 4);
const easeInOutCubic = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

const prefersReducedMotion = () =>
  typeof window !== "undefined" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function shortestToFront(angle: number) {
  const rem = ((angle % TWO_PI) + TWO_PI) % TWO_PI;
  const delta = rem <= Math.PI ? -rem : TWO_PI - rem;
  return angle + delta;
}

function cameraMetrics(w: number, h: number, fovDeg: number) {
  const targetFrac = Math.min(0.54, (w * 0.42) / Math.max(1, h));
  const desiredWorldH = J / Math.max(0.28, targetFrac);
  const wantZ = desiredWorldH / (2 * Math.tan((fovDeg * Math.PI) / 360));
  const worldPerPx = desiredWorldH / Math.max(1, h);
  const camDistPx = wantZ / worldPerPx;
  return { desiredWorldH, wantZ, worldPerPx, camDistPx };
}

function blendCamDistPx(fromDist: number, toDist: number, e: number) {
  const invFrom = 1 / Math.max(100, fromDist);
  const invTo = 1 / Math.max(100, toDist);
  const inv = Math.max(1 / 12000, invFrom + (invTo - invFrom) * e);
  return 1 / inv;
}

function originToPose(origin: InspectOrigin | null, w: number, h: number, worldPerPx: number, inspectCamDistPx: number) {
  if (!origin) {
    return { x: 0, y: -64, z: 0, scale: 0.84, rotX: 0, vpX: w / 2, vpY: h / 2, camDistPx: inspectCamDistPx };
  }
  const vpX = origin.vpX ?? origin.x;
  const vpY = origin.vpY ?? origin.y;
  const hasSlot3D =
    origin.camDistPx !== undefined &&
    origin.unitPx !== undefined &&
    origin.slotX !== undefined &&
    origin.slotY !== undefined &&
    origin.slotZ !== undefined &&
    origin.slotW !== undefined;

  if (hasSlot3D) {
    const sCrate = origin.unitPx! * worldPerPx;
    return {
      x: origin.slotX! * sCrate,
      y: origin.slotY! * sCrate,
      z: origin.slotZ! * sCrate,
      scale: Math.max(0.12, (origin.slotW! * sCrate) / J),
      rotX: origin.rotX ?? 0,
      vpX,
      vpY,
      camDistPx: origin.camDistPx!,
    };
  }

  return {
    x: (origin.x - vpX) * worldPerPx,
    y: (vpY - origin.y) * worldPerPx,
    z: 0,
    scale: Math.max(0.12, (origin.size * worldPerPx) / J),
    rotX: origin.rotX ?? 0,
    vpX,
    vpY,
    camDistPx: inspectCamDistPx,
  };
}

type CameraRigCache = {
  ox: number;
  oy: number;
  w: number;
  h: number;
  z: number;
  fov: number;
  offsetOn: boolean;
};

function applyCameraRig(
  cam: THREE.PerspectiveCamera,
  w: number,
  h: number,
  desiredWorldH: number,
  worldPerPx: number,
  camDistPx: number,
  vpX: number,
  vpY: number,
  cache: React.MutableRefObject<CameraRigCache>
) {
  const z = camDistPx * worldPerPx;
  const fov = (2 * Math.atan((desiredWorldH / 2) / Math.max(10, z)) * 180) / Math.PI;
  const ox = w / 2 - vpX;
  const oy = h / 2 - vpY;
  const nearZero = Math.abs(ox) < 0.05 && Math.abs(oy) < 0.05;
  const c = cache.current;

  const zChanged = Math.abs(c.z - z) > 0.1;
  const projChanged =
    c.w !== w ||
    c.h !== h ||
    Math.abs(c.fov - fov) > 0.005 ||
    c.offsetOn !== !nearZero ||
    Math.abs(c.ox - ox) > 0.05 ||
    Math.abs(c.oy - oy) > 0.05;

  if (!zChanged && !projChanged) return;

  if (zChanged) {
    cam.position.set(0, 0, z);
    cam.lookAt(0, 0, 0);
  }

  cam.fov = fov;
  cam.near = Math.max(10, z - 2000);
  cam.far = z + 2500;

  if (nearZero) {
    if (c.offsetOn) cam.clearViewOffset();
    cam.updateProjectionMatrix();
    c.ox = 0;
    c.oy = 0;
    c.offsetOn = false;
  } else {
    cam.setViewOffset(w, h, ox, oy, w, h);
    c.ox = ox;
    c.oy = oy;
    c.offsetOn = true;
  }

  c.w = w;
  c.h = h;
  c.z = z;
  c.fov = fov;
}

function syncOccluders(
  group: THREE.Group | null,
  meshes: (THREE.Mesh | null)[],
  origin: InspectOrigin | null | undefined,
  worldPerPx: number
) {
  if (!group) return;
  const list = origin?.occluders;
  if (!list || !list.length || origin?.unitPx === undefined) {
    group.visible = false;
    return;
  }

  const sCrate = origin.unitPx * worldPerPx;
  group.visible = true;
  for (let i = 0; i < MAX_OCCLUDERS; i++) {
    const m = meshes[i];
    if (!m) continue;
    const o = list[i];
    if (!o) {
      m.visible = false;
      continue;
    }
    m.visible = true;
    m.position.set(o.x * sCrate, o.y * sCrate, o.z * sCrate);
    m.rotation.set(o.rotX, 0, 0);
    m.scale.set(o.w * sCrate, o.h * sCrate, o.d * sCrate);
  }
}

function computeBandFracs(tracks: InspectTrack[]) {
  const durs = tracks.map((t) => Math.max(1, t.duration || 1));
  if (durs.length <= 1) return [] as number[];
  const total = durs.reduce((a, b) => a + b, 0);
  const out: number[] = [];
  let acc = 0;
  for (let i = 0; i < durs.length - 1; i++) {
    acc += durs[i];
    out.push(acc / total);
  }
  return out;
}

type BackHit = { row: number; action: "play" | "next" | "add" } | null;

type Pose = {
  x: number;
  y: number;
  z: number;
  scale: number;
  rotX: number;
  rotY: number;
  slide: number;
  vpX: number;
  vpY: number;
  camDistPx: number;
};

type FlightState = {
  mode: "waiting" | "enter" | "idle" | "exit" | "finishing";
  startMs: number;
  durationMs: number;
  from: Pose | null;
  to: Pose | null;
  exitFired: boolean;
  settledAtMs: number;
  enterFrames: number;
  finishFrames: number;
};

type AnimState = {
  posX: number;
  posY: number;
  posZ: number;
  rotY: number;
  targetRotY: number;
  rotX: number;
  targetRotX: number;
  scale: number;
  slide: number;
  targetSlide: number;
  discAngle: number;
  discSpinVel: number;
  hoverX: number;
  hoverY: number;
  discHovered: boolean;
  suppressDiscHover: boolean;
  dragging: "none" | "jacket" | "disc";
  isBack: boolean;
};

type ChromeRefs = {
  scrim: React.RefObject<HTMLDivElement | null>;
  top: React.RefObject<HTMLDivElement | null>;
  dock: React.RefObject<HTMLDivElement | null>;
};

type ControlRef = {
  tuckAndExit: () => void;
};

function trimText(g: CanvasRenderingContext2D, text: string, maxW: number) {
  if (g.measureText(text).width <= maxW) return text;
  let s = text;
  while (s.length > 1 && g.measureText(s + "…").width > maxW) s = s.slice(0, -1);
  return s + "…";
}

function drawCroppedArt(g: CanvasRenderingContext2D, img: HTMLImageElement | null, title: string, size: number) {
  g.fillStyle = "#d6d5d0";
  g.fillRect(0, 0, size, size);
  if (img && img.naturalWidth > 0) {
    const ir = img.naturalWidth / img.naturalHeight;
    let sx = 0, sy = 0, sw = img.naturalWidth, sh = img.naturalHeight;
    if (ir > 1) {
      sw = img.naturalHeight;
      sx = (img.naturalWidth - sw) / 2;
    } else if (ir < 1) {
      sh = img.naturalWidth;
      sy = (img.naturalHeight - sh) / 2;
    }
    g.drawImage(img, sx, sy, sw, sh, 0, 0, size, size);
  } else {
    g.fillStyle = "rgba(23,23,22,0.14)";
    g.font = `700 ${Math.round(size * 0.24)}px ${FONT_STACK}`;
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText((title || "").slice(0, 2).toUpperCase(), size / 2, size / 2);
  }
}

function drawFrontCanvas(c: HTMLCanvasElement, img: HTMLImageElement | null, title: string) {
  if (c.width !== TEX || c.height !== TEX) {
    c.width = TEX;
    c.height = TEX;
  }
  const g = c.getContext("2d")!;
  drawCroppedArt(g, img, title, TEX);

  // Subtle opening shadow along the right edge matching the +X jacket mouth
  const edgeGrad = g.createLinearGradient(TEX - 14, 0, TEX, 0);
  edgeGrad.addColorStop(0, "rgba(23,23,22,0)");
  edgeGrad.addColorStop(1, "rgba(23,23,22,0.16)");
  g.fillStyle = edgeGrad;
  g.fillRect(TEX - 14, 0, 14, TEX);

  g.strokeStyle = "rgba(23,23,22,0.22)";
  g.lineWidth = 3;
  g.strokeRect(1.5, 1.5, TEX - 3, TEX - 3);
}

function drawBackCanvas(
  c: HTMLCanvasElement,
  p: {
    item: InspectItem;
    fmt: (s: number) => string;
    scrollY: number;
    hover: BackHit;
    hasNext: boolean;
    hasAdd: boolean;
  }
) {
  if (c.width !== TEX || c.height !== TEX) {
    c.width = TEX;
    c.height = TEX;
  }
  const g = c.getContext("2d")!;
  const { item, fmt, scrollY, hover, hasNext, hasAdd } = p;

  g.fillStyle = "#ecebe6";
  g.fillRect(0, 0, TEX, TEX);

  g.fillStyle = "#171716";
  g.fillRect(0, 0, TEX, HEAD_H);

  g.fillStyle = "#ff4f1f";
  g.fillRect(0, HEAD_H - 4, TEX, 4);

  g.fillStyle = "#e8e7e3";
  g.textAlign = "left";
  g.textBaseline = "alphabetic";
  g.font = `700 40px ${FONT_STACK}`;
  g.fillText(trimText(g, item.title, TEX - 210), 42, 74);

  const metaLine = [
    item.artist || "Unknown artist",
    item.kind === "single" ? "CUT" : `${item.tracks.length} TRACK${item.tracks.length === 1 ? "" : "S"}`,
    item.duration ? fmt(item.duration) : "",
  ].filter(Boolean).join("  ·  ");
  g.fillStyle = "rgba(232,231,227,0.68)";
  g.font = `500 22px ${FONT_STACK}`;
  g.fillText(trimText(g, metaLine, TEX - 210), 42, 118);

  const badge = item.kind === "single" ? "CUT" : "LP";
  g.fillStyle = "#e8e7e3";
  g.fillRect(TEX - 118, 52, 76, 44);
  g.fillStyle = "#171716";
  g.font = `700 20px ${FONT_STACK}`;
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText(badge, TEX - 80, 75);

  g.save();
  g.beginPath();
  g.rect(0, LIST_TOP, TEX, LIST_VIEW_H);
  g.clip();

  const totalH = item.tracks.length * ROW_H;
  const maxScroll = Math.max(0, totalH - LIST_VIEW_H);
  const clampedScroll = Math.max(0, Math.min(maxScroll, scrollY));

  item.tracks.forEach((tr, i) => {
    const ry = LIST_TOP + i * ROW_H - clampedScroll;
    if (ry + ROW_H < LIST_TOP || ry > LIST_BOTTOM) return;

    const isActive = Boolean(item.isCurrent) && i === (item.activeTrackIdx ?? 0);
    const isRowHov = hover?.row === i;

    if (isActive) {
      g.fillStyle = "rgba(255, 79, 31, 0.16)";
      g.fillRect(24, ry, TEX - 62, ROW_H - 1);
      g.fillStyle = "#ff4f1f";
      g.fillRect(24, ry, 7, ROW_H - 1);
    } else if (isRowHov) {
      g.fillStyle = "rgba(23, 23, 22, 0.06)";
      g.fillRect(24, ry, TEX - 62, ROW_H - 1);
    }

    g.fillStyle = "rgba(23, 23, 22, 0.12)";
    g.fillRect(30, ry + ROW_H - 1, TEX - 74, 1);

    const midY = ry + ROW_H / 2;
    g.textBaseline = "middle";

    g.fillStyle = isActive ? "#171716" : "rgba(23, 23, 22, 0.45)";
    g.font = `700 20px ${FONT_STACK}`;
    g.textAlign = "left";
    g.fillText(String(i + 1).padStart(2, "0"), 44, midY);

    const durRight = hasNext || hasAdd ? 702 : BTN_PLAY.x - 16;
    const titleMaxW = durRight - 102 - 96;
    g.fillStyle = "#171716";
    g.font = `${isActive ? 700 : 500} 24px ${FONT_STACK}`;
    g.fillText(trimText(g, tr.title, Math.max(120, titleMaxW)), 96, midY);

    g.fillStyle = "rgba(23, 23, 22, 0.56)";
    g.font = `500 20px ${FONT_STACK}`;
    g.textAlign = "right";
    g.fillText(tr.duration ? fmt(tr.duration) : "--:--", durRight, midY);

    const drawChip = (b: { x: number; w: number; label: string }, action: "play" | "next" | "add") => {
      const activeBtn = isRowHov && hover?.action === action;
      const by = ry + 15;
      const bh = 38;
      g.fillStyle = activeBtn ? (action === "play" ? "#ff4f1f" : "#171716") : isRowHov ? "#e8e7e3" : "rgba(232,231,227,0.7)";
      g.fillRect(b.x, by, b.w, bh);
      g.strokeStyle = activeBtn ? (action === "play" ? "#b83714" : "#171716") : isRowHov ? "#171716" : "rgba(23,23,22,0.2)";
      g.lineWidth = 2;
      g.strokeRect(b.x + 1, by + 1, b.w - 2, bh - 2);
      g.fillStyle = activeBtn ? (action === "play" ? "#171716" : "#e8e7e3") : isRowHov ? "#171716" : "rgba(23,23,22,0.6)";
      g.font = `700 16px ${FONT_STACK}`;
      g.textAlign = "center";
      g.fillText(b.label, b.x + b.w / 2, midY + 0.5);
    };

    drawChip(BTN_PLAY, "play");
    if (hasNext) drawChip(BTN_NEXT, "next");
    if (hasAdd) drawChip(BTN_ADD, "add");
  });
  g.restore();

  if (maxScroll > 0) {
    const sbX = TEX - 26;
    const sbW = 6;
    g.fillStyle = "rgba(23,23,22,0.1)";
    g.fillRect(sbX, LIST_TOP, sbW, LIST_VIEW_H);
    const thumbH = Math.max(54, (LIST_VIEW_H / totalH) * LIST_VIEW_H);
    const thumbY = LIST_TOP + (clampedScroll / maxScroll) * (LIST_VIEW_H - thumbH);
    g.fillStyle = "#171716";
    g.fillRect(sbX, thumbY, sbW, thumbH);
  }

  g.fillStyle = "rgba(23,23,22,0.14)";
  g.fillRect(30, LIST_BOTTOM, TEX - 60, 1);
  g.fillStyle = "rgba(23,23,22,0.42)";
  g.font = `600 15px ${FONT_STACK}`;
  g.textAlign = "left";
  g.textBaseline = "middle";
  g.fillText("VIVARIUM / LINER CARD", 42, 999);
  if (maxScroll > 0) {
    g.textAlign = "right";
    g.fillText(`SCROLL · ${item.tracks.length} TRACKS`, TEX - 42, 999);
  }

  g.strokeStyle = "rgba(23,23,22,0.24)";
  g.lineWidth = 3;
  g.strokeRect(1.5, 1.5, TEX - 3, TEX - 3);
}

function drawGrooveCanvas(c: HTMLCanvasElement, bandFracs: number[]) {
  const S = 1024;
  if (c.width !== S || c.height !== S) {
    c.width = S;
    c.height = S;
  }
  const g = c.getContext("2d")!;
  g.fillStyle = "#111110";
  g.fillRect(0, 0, S, S);
  const rIn = 186;
  const rOut = 500;
  const span = rOut - rIn;
  for (let r = rIn; r < rOut; r += 2.2) {
    const h = Math.abs(Math.sin(r * 12.9898) * 43758.5453) % 1;
    g.strokeStyle = `rgba(255,255,255,${0.025 + 0.045 * h})`;
    g.lineWidth = 1;
    g.beginPath();
    g.arc(S / 2, S / 2, r, 0, TWO_PI);
    g.stroke();
  }
  if (bandFracs.length > 0) {
    g.strokeStyle = "rgba(0,0,0,0.9)";
    g.lineWidth = 5;
    for (const f of bandFracs) {
      if (f <= 0 || f >= 1) continue;
      g.beginPath();
      g.arc(S / 2, S / 2, rOut - f * span, 0, TWO_PI);
      g.stroke();
    }
  }
  g.strokeStyle = "rgba(255,255,255,0.12)";
  g.lineWidth = 3;
  g.beginPath();
  g.arc(S / 2, S / 2, 508, 0, TWO_PI);
  g.stroke();
}

function makeSheenTex() {
  const S = 512;
  const c = document.createElement("canvas");
  c.width = c.height = S;
  const g = c.getContext("2d")!;
  const k = g.createConicGradient(0, S / 2, S / 2);
  const stops: [number, number][] = [
    [0, 0], [0.08, 0.55], [0.16, 0],
    [0.5, 0], [0.58, 0.45], [0.66, 0], [1, 0],
  ];
  stops.forEach(([p, a]) => k.addColorStop(p, `rgba(255,255,255,${a})`));
  g.fillStyle = k;
  g.fillRect(0, 0, S, S);
  return new THREE.CanvasTexture(c);
}

function arcText(g: CanvasRenderingContext2D, text: string, r: number, mid: number, bottom: boolean) {
  let chars = [...text];
  const width = (cs: string[]) => cs.reduce((a, ch) => a + g.measureText(ch).width, 0) / r;
  while (chars.length > 3 && width(chars) > 2.5) chars = [...chars.slice(0, -2), "…"];
  const w = chars.map((ch) => g.measureText(ch).width);
  let a = bottom ? mid + width(chars) / 2 : mid - width(chars) / 2;
  chars.forEach((ch, i) => {
    const half = w[i] / 2 / r;
    a += bottom ? -half : half;
    g.save();
    g.translate(256 + Math.cos(a) * r, 256 + Math.sin(a) * r);
    g.rotate(a + (bottom ? -Math.PI / 2 : Math.PI / 2));
    g.fillText(ch, 0, 0);
    g.restore();
    a += bottom ? -half : half;
  });
}

function drawLabelCanvas(c: HTMLCanvasElement, img: HTMLImageElement | null, title: string, artist: string) {
  const S = 512;
  if (c.width !== S || c.height !== S) {
    c.width = S;
    c.height = S;
  }
  const g = c.getContext("2d")!;
  if (img && img.naturalWidth > 0) {
    drawCroppedArt(g, img, title, S);
  } else {
    g.fillStyle = "#ecebe6";
    g.fillRect(0, 0, S, S);
    g.fillStyle = "#171716";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.font = `700 30px ${FONT_STACK}`;
    arcText(g, title || "", 188, -Math.PI / 2, false);
    if (artist) {
      g.font = `400 24px ${FONT_STACK}`;
      arcText(g, artist, 188, Math.PI / 2, true);
    }
  }
  g.strokeStyle = "rgba(23,23,22,0.55)";
  g.lineWidth = 4;
  g.beginPath();
  g.arc(S / 2, S / 2, S / 2 - 2, 0, TWO_PI);
  g.stroke();

  g.fillStyle = "#e8e7e3";
  g.beginPath();
  g.arc(S / 2, S / 2, 11, 0, TWO_PI);
  g.fill();
  g.strokeStyle = "rgba(23,23,22,0.4)";
  g.lineWidth = 2;
  g.stroke();
}

function hitBackCanvas(cx: number, cy: number, item: InspectItem, scrollY: number, hasNext: boolean, hasAdd: boolean): BackHit {
  if (cy < LIST_TOP || cy > LIST_BOTTOM) return null;
  const row = Math.floor((cy - LIST_TOP + scrollY) / ROW_H);
  if (row < 0 || row >= item.tracks.length) return null;
  const ry = LIST_TOP + row * ROW_H - scrollY;
  const inBtnY = cy >= ry + 10 && cy <= ry + 58;
  if (inBtnY) {
    if (cx >= BTN_PLAY.x && cx <= BTN_PLAY.x + BTN_PLAY.w) return { row, action: "play" };
    if (hasNext && cx >= BTN_NEXT.x && cx <= BTN_NEXT.x + BTN_NEXT.w) return { row, action: "next" };
    if (hasAdd && cx >= BTN_ADD.x && cx <= BTN_ADD.x + BTN_ADD.w) return { row, action: "add" };
  }
  if (cx >= 24 && cx < BTN_PLAY.x) return { row, action: "play" };
  return null;
}

function applyChrome(chrome: ChromeRefs, scrimA: number, uiA: number, dockOffsetY = 0) {
  if (chrome.scrim.current) chrome.scrim.current.style.opacity = String(scrimA * MAX_SCRIM_ALPHA);
  if (chrome.top.current) chrome.top.current.style.opacity = String(uiA);
  if (chrome.dock.current) {
    chrome.dock.current.style.opacity = String(uiA);
    chrome.dock.current.style.transform = `translate3d(0, ${dockOffsetY.toFixed(2)}px, 0)`;
  }
}

// Pin light onto moving sleeve and blend direction toward queue.tsx's (-260, +100, 680) crate angle when tilted
function syncLight(light: THREE.DirectionalLight | null, x: number, y: number, z: number, queueBlend = 0) {
  if (!light) return;
  const b = Math.max(0, Math.min(1, queueBlend));
  light.position.set(x - 55 - 205 * b, y + 75 + 25 * b, z + 680);
  light.target.position.set(x, y, z);
  light.target.updateMatrixWorld();
}

function InspectScene(p: {
  item: InspectItem;
  phase: InspectPhase;
  openSeq: number;
  origin: InspectOrigin | null;
  getOrigin?: () => InspectOrigin | null;
  onSourceHidden?: (hidden: boolean) => void;
  fmt: (s: number) => string;
  hasNext: boolean;
  hasAdd: boolean;
  scrollRef: React.MutableRefObject<number>;
  scrollTick: number;
  lastDragEndRef: React.MutableRefObject<number>;
  chrome: ChromeRefs;
  controlRef: React.MutableRefObject<ControlRef>;
  onSideChange: (isBack: boolean) => void;
  onCursorChange: (c: string) => void;
  onPlayTrack: (trackIdx: number) => void;
  onPlayTrackNext?: (track: InspectTrack) => void;
  onAddTrackQueue?: (track: InspectTrack) => void;
  onEnterComplete: () => void;
  onExitComplete: () => void;
}) {
  const { item, phase, openSeq, chrome, controlRef, scrollRef, scrollTick } = p;
  const { camera, size, scene, invalidate } = useThree();
  const rootRef = useRef<THREE.Group>(null);
  const jacketRef = useRef<THREE.Group>(null);
  const discGroupRef = useRef<THREE.Group>(null);
  const discSpinRef = useRef<THREE.Group>(null);
  const occluderGroupRef = useRef<THREE.Group>(null);
  const occluderMeshRefs = useRef<(THREE.Mesh | null)[]>([]);
  const lightRef = useRef<THREE.DirectionalLight | null>(null);
  const shadowPlaneRef = useRef<THREE.Mesh>(null);
  const shadowMatRef = useRef<THREE.ShadowMaterial>(null);
  const camCacheRef = useRef<CameraRigCache>({
    ox: 0,
    oy: 0,
    w: 0,
    h: 0,
    z: 820,
    fov: INSPECT_FOV,
    offsetOn: false,
  });

  const pRef = useRef(p);
  pRef.current = p;

  const isLive = phase !== "closed";
  const isLiveRef = useRef(isLive);
  isLiveRef.current = isLive;

  const [img, setImg] = useState<HTMLImageElement | null>(() => getCachedImage(item.art));
  const [hoverBack, setHoverBack] = useState<BackHit>(null);

  const waitTimerRef = useRef(0);
  const openSeqRef = useRef(0);
  const sourceHiddenRef = useRef(false);

  useEffect(() => {
    const light = lightRef.current;
    if (!light) return;
    scene.add(light.target);
    return () => {
      scene.remove(light.target);
    };
  }, [scene]);

  const setSourceHidden = useCallback((hidden: boolean) => {
    if (sourceHiddenRef.current === hidden) return;
    sourceHiddenRef.current = hidden;
    pRef.current.onSourceHidden?.(hidden);
  }, []);

  const flightRef = useRef<FlightState>({
    mode: "idle",
    startMs: 0,
    durationMs: ENTER_MS,
    from: null,
    to: null,
    exitFired: false,
    settledAtMs: 0,
    enterFrames: 0,
    finishFrames: 0,
  });

  const animRef = useRef<AnimState>({
    posX: 0,
    posY: REST_Y,
    posZ: 0,
    rotY: 0,
    targetRotY: 0,
    rotX: 0,
    targetRotX: 0,
    scale: 1,
    slide: DISC_TUCKED,
    targetSlide: DISC_REST,
    discAngle: 0,
    discSpinVel: 0,
    hoverX: 0,
    hoverY: 0,
    discHovered: false,
    suppressDiscHover: false,
    dragging: "none",
    isBack: false,
  });

  const dragMeta = useRef<{
    startX: number;
    startY: number;
    lastX: number;
    lastT: number;
    startRotY: number;
    startSlide: number;
    velX: number;
    moved: number;
    backCandidate: BackHit;
  } | null>(null);

  // Reusable persistent canvases + textures (zero GPU allocation per album click)
  const frontCanvas = useMemo(() => document.createElement("canvas"), []);
  const backCanvas = useMemo(() => document.createElement("canvas"), []);
  const grooveCanvas = useMemo(() => document.createElement("canvas"), []);
  const labelCanvas = useMemo(() => document.createElement("canvas"), []);

  const frontTex = useMemo(() => {
    const t = new THREE.CanvasTexture(frontCanvas);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 8;
    return t;
  }, [frontCanvas]);
  const backTex = useMemo(() => {
    const t = new THREE.CanvasTexture(backCanvas);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 8;
    return t;
  }, [backCanvas]);
  const grooveTex = useMemo(() => {
    const t = new THREE.CanvasTexture(grooveCanvas);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 8;
    return t;
  }, [grooveCanvas]);
  const labelTex = useMemo(() => {
    const t = new THREE.CanvasTexture(labelCanvas);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 8;
    return t;
  }, [labelCanvas]);
  const sheenTex = useMemo(makeSheenTex, []);

  useEffect(() => () => {
    frontTex.dispose();
    backTex.dispose();
    grooveTex.dispose();
    labelTex.dispose();
    sheenTex.dispose();
    clearTimeout(waitTimerRef.current);
  }, [frontTex, backTex, grooveTex, labelTex, sheenTex]);

  const bandSig = useMemo(
    () => computeBandFracs(item.tracks).map((f) => f.toFixed(4)).join(","),
    [item.tracks]
  );

  useEffect(() => {
    drawGrooveCanvas(grooveCanvas, bandSig ? bandSig.split(",").map(Number) : []);
    grooveTex.needsUpdate = true;
    invalidate();
  }, [grooveCanvas, grooveTex, bandSig, invalidate]);

  // Resolve art immediately from shared cache when available
  useEffect(() => {
    const url = item.art;
    if (!url) {
      setImg(null);
      if (flightRef.current.mode === "waiting") {
        clearTimeout(waitTimerRef.current);
        flightRef.current.mode = prefersReducedMotion() ? "idle" : "enter";
        flightRef.current.startMs = 0;
        flightRef.current.enterFrames = 0;
      }
      return;
    }

    const cached = getCachedImage(url);
    if (cached) {
      setImg(cached);
      if (flightRef.current.mode === "waiting") {
        clearTimeout(waitTimerRef.current);
        flightRef.current.mode = prefersReducedMotion() ? "idle" : "enter";
        flightRef.current.startMs = 0;
        flightRef.current.enterFrames = 0;
      }
      return;
    }

    setImg(null);
    let dead = false;
    const el = new Image();
    if (!url.startsWith("blob:") && !url.startsWith("data:")) el.crossOrigin = "anonymous";
    const done = (ok: boolean) => {
      if (dead) return;
      if (ok) {
        registerImage(url, el);
        setImg(el);
        drawFrontCanvas(frontCanvas, el, pRef.current.item.title);
        frontTex.needsUpdate = true;
        drawLabelCanvas(labelCanvas, el, pRef.current.item.title, pRef.current.item.artist);
        labelTex.needsUpdate = true;
      }
      if (flightRef.current.mode === "waiting") {
        clearTimeout(waitTimerRef.current);
        flightRef.current.mode = prefersReducedMotion() ? "idle" : "enter";
        flightRef.current.startMs = 0;
        flightRef.current.enterFrames = 0;
      }
      invalidate();
    };
    el.onload = () => done(true);
    el.onerror = () => done(false);
    el.src = url;
    return () => {
      dead = true;
    };
  }, [item.art, frontCanvas, frontTex, labelCanvas, labelTex, invalidate]);

  useEffect(() => {
    drawFrontCanvas(frontCanvas, img, item.title);
    frontTex.needsUpdate = true;
    invalidate();
  }, [frontCanvas, frontTex, img, item.title, invalidate]);

  useEffect(() => {
    drawLabelCanvas(labelCanvas, img, item.title, item.artist);
    labelTex.needsUpdate = true;
    invalidate();
  }, [labelCanvas, labelTex, img, item.title, item.artist, invalidate]);

  useEffect(() => {
    drawBackCanvas(backCanvas, {
      item,
      fmt: pRef.current.fmt,
      scrollY: scrollRef.current,
      hover: hoverBack,
      hasNext: p.hasNext,
      hasAdd: p.hasAdd,
    });
    backTex.needsUpdate = true;
    invalidate();
  }, [backCanvas, backTex, item, hoverBack, p.hasNext, p.hasAdd, scrollTick, scrollRef, invalidate]);

  // Arm entrance synchronously BEFORE paint: draw target textures and align camera + occluders to origin
  useLayoutEffect(() => {
    if (openSeq === 0 || openSeqRef.current === openSeq) return;
    openSeqRef.current = openSeq;
    clearTimeout(waitTimerRef.current);

    const curItem = pRef.current.item;
    const syncImg = getCachedImage(curItem.art);
    const hasArtReady = !curItem.art || Boolean(syncImg);
    const reduced = prefersReducedMotion();

    drawFrontCanvas(frontCanvas, syncImg, curItem.title);
    frontTex.needsUpdate = true;
    drawLabelCanvas(labelCanvas, syncImg, curItem.title, curItem.artist);
    labelTex.needsUpdate = true;
    drawGrooveCanvas(grooveCanvas, computeBandFracs(curItem.tracks));
    grooveTex.needsUpdate = true;
    drawBackCanvas(backCanvas, {
      item: curItem,
      fmt: pRef.current.fmt,
      scrollY: 0,
      hover: null,
      hasNext: pRef.current.hasNext,
      hasAdd: pRef.current.hasAdd,
    });
    backTex.needsUpdate = true;

    const cam = camera as THREE.PerspectiveCamera;
    const { desiredWorldH, worldPerPx, camDistPx } = cameraMetrics(size.width, size.height, INSPECT_FOV);

    const startOrigin = pRef.current.getOrigin?.() ?? pRef.current.origin;
    const start = originToPose(startOrigin, size.width, size.height, worldPerPx, camDistPx);

    const fl = flightRef.current;
    fl.exitFired = false;
    fl.startMs = 0;
    fl.durationMs = ENTER_MS;
    fl.enterFrames = 0;
    fl.finishFrames = 0;
    fl.settledAtMs = reduced ? performance.now() : 0;
    fl.from = {
      x: start.x,
      y: start.y,
      z: start.z,
      scale: start.scale,
      rotX: start.rotX,
      rotY: 0,
      slide: DISC_TUCKED,
      vpX: start.vpX,
      vpY: start.vpY,
      camDistPx: start.camDistPx,
    };
    fl.to = {
      x: 0,
      y: REST_Y,
      z: 0,
      scale: 1,
      rotX: 0,
      rotY: 0,
      slide: DISC_REST,
      vpX: size.width / 2,
      vpY: size.height / 2,
      camDistPx,
    };

    const a = animRef.current;
    a.posX = reduced ? 0 : start.x;
    a.posY = reduced ? REST_Y : start.y;
    a.posZ = reduced ? 0 : start.z;
    a.rotY = 0;
    a.targetRotY = 0;
    a.rotX = reduced ? 0 : start.rotX;
    a.targetRotX = 0;
    a.scale = reduced ? 1 : start.scale;
    a.slide = reduced ? DISC_REST : DISC_TUCKED;
    a.targetSlide = DISC_REST;
    a.discAngle = 0;
    a.discSpinVel = 0;
    a.discHovered = false;
    a.suppressDiscHover = false;
    a.dragging = "none";
    a.isBack = false;

    applyCameraRig(
      cam,
      size.width,
      size.height,
      desiredWorldH,
      worldPerPx,
      reduced ? camDistPx : start.camDistPx,
      reduced ? size.width / 2 : start.vpX,
      reduced ? size.height / 2 : start.vpY,
      camCacheRef
    );

    if (rootRef.current) {
      rootRef.current.position.set(a.posX, a.posY, a.posZ);
      rootRef.current.scale.setScalar(a.scale);
      rootRef.current.visible = reduced || hasArtReady;
    }
    if (jacketRef.current) jacketRef.current.rotation.set(a.rotX, a.rotY, 0);
    if (discGroupRef.current) discGroupRef.current.position.set(a.slide, 0, 0);
    if (discSpinRef.current) discSpinRef.current.rotation.z = 0;
    if (shadowPlaneRef.current) shadowPlaneRef.current.position.z = a.posZ - 165;
    syncLight(lightRef.current, a.posX, a.posY, a.posZ, reduced ? 0 : Math.min(1, a.rotX / 1.0));
    if (shadowMatRef.current) shadowMatRef.current.opacity = reduced ? MAX_SHADOW_ALPHA : 0;

    if (reduced) {
      if (occluderGroupRef.current) occluderGroupRef.current.visible = false;
    } else {
      syncOccluders(occluderGroupRef.current, occluderMeshRefs.current, startOrigin, worldPerPx);
    }

    setHoverBack(null);
    pRef.current.onSideChange(false);

    if (reduced) {
      fl.mode = "idle";
      applyChrome(chrome, 1, 1, 0);
      setSourceHidden(true);
      pRef.current.onEnterComplete();
    } else if (hasArtReady) {
      fl.mode = "enter";
      applyChrome(chrome, 0, 0, 10);
      setSourceHidden(false);
    } else {
      fl.mode = "waiting";
      applyChrome(chrome, 0, 0, 10);
      setSourceHidden(false);
      waitTimerRef.current = window.setTimeout(() => {
        if (flightRef.current.mode === "waiting") {
          flightRef.current.mode = "enter";
          flightRef.current.startMs = 0;
          flightRef.current.enterFrames = 0;
          invalidate();
        }
      }, IMG_WAIT_FALLBACK_MS);
    }
    invalidate();
  }, [
    openSeq,
    camera,
    size.width,
    size.height,
    chrome,
    frontCanvas,
    frontTex,
    labelCanvas,
    labelTex,
    grooveCanvas,
    grooveTex,
    backCanvas,
    backTex,
    invalidate,
    setSourceHidden,
  ]);

  // Clear immediately when externally closed (Play / Queue / Remove)
  useEffect(() => {
    if (phase !== "closed") return;
    clearTimeout(waitTimerRef.current);
    flightRef.current.mode = "idle";
    flightRef.current.exitFired = false;
    flightRef.current.from = null;
    flightRef.current.to = null;
    flightRef.current.enterFrames = 0;
    flightRef.current.finishFrames = 0;
    animRef.current.dragging = "none";
    animRef.current.discHovered = false;
    animRef.current.suppressDiscHover = false;
    const { desiredWorldH, worldPerPx, camDistPx } = cameraMetrics(size.width, size.height, INSPECT_FOV);
    applyCameraRig(
      camera as THREE.PerspectiveCamera,
      size.width,
      size.height,
      desiredWorldH,
      worldPerPx,
      camDistPx,
      size.width / 2,
      size.height / 2,
      camCacheRef
    );
    if (occluderGroupRef.current) occluderGroupRef.current.visible = false;
    if (rootRef.current) rootRef.current.visible = false;
    if (shadowMatRef.current) shadowMatRef.current.opacity = 0;
    applyChrome(chrome, 0, 0, 10);
    setSourceHidden(false);
    invalidate();
  }, [phase, camera, size.width, size.height, chrome, invalidate, setSourceHidden]);

  // Imperative exit trigger exposed to Inspect shell
  useEffect(() => {
    controlRef.current = {
      tuckAndExit: () => {
        clearTimeout(waitTimerRef.current);
        const fl = flightRef.current;
        const a = animRef.current;
        a.dragging = "none";
        a.discHovered = false;

        const { desiredWorldH, worldPerPx, camDistPx } = cameraMetrics(size.width, size.height, INSPECT_FOV);
        if (prefersReducedMotion() || fl.mode === "waiting") {
          fl.mode = "idle";
          fl.exitFired = true;
          applyCameraRig(
            camera as THREE.PerspectiveCamera,
            size.width,
            size.height,
            desiredWorldH,
            worldPerPx,
            camDistPx,
            size.width / 2,
            size.height / 2,
            camCacheRef
          );
          if (occluderGroupRef.current) occluderGroupRef.current.visible = false;
          if (rootRef.current) rootRef.current.visible = false;
          if (shadowMatRef.current) shadowMatRef.current.opacity = 0;
          applyChrome(chrome, 0, 0, 10);
          setSourceHidden(false);
          pRef.current.onExitComplete();
          return;
        }

        const liveOrigin = pRef.current.getOrigin?.() ?? pRef.current.origin;
        const target = originToPose(liveOrigin, size.width, size.height, worldPerPx, camDistPx);
        const c = camCacheRef.current;
        const curVpX = size.width / 2 - c.ox;
        const curVpY = size.height / 2 - c.oy;
        const curCamDistPx = Math.max(100, c.z / worldPerPx);

        fl.mode = "exit";
        fl.startMs = 0;
        fl.durationMs = EXIT_MS;
        fl.exitFired = false;
        fl.finishFrames = 0;
        fl.from = {
          x: a.posX,
          y: a.posY,
          z: a.posZ,
          scale: a.scale,
          rotX: a.rotX,
          rotY: a.rotY,
          slide: a.slide,
          vpX: curVpX,
          vpY: curVpY,
          camDistPx: curCamDistPx,
        };
        fl.to = {
          x: target.x,
          y: target.y,
          z: target.z,
          scale: target.scale,
          rotX: target.rotX,
          rotY: shortestToFront(a.rotY),
          slide: DISC_TUCKED,
          vpX: target.vpX,
          vpY: target.vpY,
          camDistPx: target.camDistPx,
        };
        syncOccluders(occluderGroupRef.current, occluderMeshRefs.current, liveOrigin, worldPerPx);
        invalidate();
      },
    };
  }, [controlRef, camera, size.width, size.height, chrome, invalidate, setSourceHidden]);

  // Attach global drag listeners ONLY while Inspect is live
  useEffect(() => {
    if (!isLive) return;

    const getWorldPerPx = () => cameraMetrics(size.width, size.height, INSPECT_FOV).worldPerPx;

    const onMove = (e: PointerEvent) => {
      const a = animRef.current;
      a.hoverX = (e.clientX / Math.max(1, window.innerWidth) - 0.5) * 2;
      a.hoverY = (e.clientY / Math.max(1, window.innerHeight) - 0.5) * 2;

      const d = dragMeta.current;
      if (!d || a.dragging === "none") return;

      const now = performance.now();
      const dt = Math.max(1, now - d.lastT);
      const dx = e.clientX - d.lastX;
      d.moved = Math.hypot(e.clientX - d.startX, e.clientY - d.startY);
      d.velX = d.velX * 0.55 + (dx / dt) * 0.45;
      d.lastX = e.clientX;
      d.lastT = now;

      if (a.dragging === "jacket") {
        const totalDx = e.clientX - d.startX;
        const totalDy = e.clientY - d.startY;
        a.targetRotY = d.startRotY + totalDx * 0.0085;
        a.targetRotX = Math.max(-0.28, Math.min(0.28, totalDy * 0.0022));
      } else if (a.dragging === "disc") {
        const totalDx = e.clientX - d.startX;
        const sign = Math.cos(a.rotY) < 0 ? -1 : 1;
        const invScale = 1 / Math.max(0.5, a.scale);
        const nextSlide = Math.max(
          DISC_TUCKED,
          Math.min(DISC_MAX, d.startSlide + totalDx * getWorldPerPx() * invScale * sign)
        );
        a.discSpinVel += (nextSlide - a.targetSlide) * 0.035;
        a.targetSlide = nextSlide;
      }
    };

    const onUp = () => {
      const a = animRef.current;
      const d = dragMeta.current;
      if (!d || a.dragging === "none") return;

      const mode = a.dragging;
      a.dragging = "none";
      dragMeta.current = null;

      if (d.moved > 5) pRef.current.lastDragEndRef.current = performance.now();

      if (mode === "jacket") {
        if (d.moved <= 6 && d.backCandidate) {
          const tr = pRef.current.item.tracks[d.backCandidate.row];
          if (tr) {
            if (d.backCandidate.action === "play") pRef.current.onPlayTrack(d.backCandidate.row);
            else if (d.backCandidate.action === "next") pRef.current.onPlayTrackNext?.(tr);
            else if (d.backCandidate.action === "add") pRef.current.onAddTrackQueue?.(tr);
          }
          a.targetRotY = Math.round(d.startRotY / Math.PI) * Math.PI;
          a.targetRotX = 0;
          pRef.current.onCursorChange("default");
          return;
        }
        const projected = a.targetRotY + d.velX * 0.55;
        a.targetRotY = Math.round(projected / Math.PI) * Math.PI;
        a.targetRotX = 0;
      } else if (mode === "disc") {
        if (d.moved <= 6) {
          const willPull = a.targetSlide <= DISC_SNAP_MID;
          a.targetSlide = willPull ? DISC_OUT : DISC_REST;
          a.discSpinVel += willPull ? 1.8 : -1.4;
          a.suppressDiscHover = !willPull;
        } else {
          const stayOut = a.targetSlide > DISC_SNAP_MID;
          a.targetSlide = stayOut ? DISC_OUT : DISC_REST;
          a.suppressDiscHover = !stayOut;
        }
      }
      pRef.current.onCursorChange(mode === "disc" ? "ew-resize" : "grab");
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [isLive, size.width, size.height]);

  useFrame((_, dtRaw) => {
    const cam = camera as THREE.PerspectiveCamera;
    const { desiredWorldH, worldPerPx, camDistPx } = cameraMetrics(size.width, size.height, INSPECT_FOV);

    if (!isLiveRef.current) {
      if (occluderGroupRef.current) occluderGroupRef.current.visible = false;
      if (rootRef.current) rootRef.current.visible = false;
      return;
    }

    const now = performance.now();
    const dt = Math.min(dtRaw, 0.05);
    const a = animRef.current;
    const fl = flightRef.current;
    let lightBlend = 0;

    if (fl.mode === "waiting") {
      if (occluderGroupRef.current) occluderGroupRef.current.visible = false;
      if (rootRef.current) rootRef.current.visible = false;
      return;
    }

    if (fl.mode === "finishing") {
      const liveOrigin = pRef.current.getOrigin?.();
      if (liveOrigin) {
        const target = originToPose(liveOrigin, size.width, size.height, worldPerPx, camDistPx);
        a.posX = target.x;
        a.posY = target.y;
        a.posZ = target.z;
        a.scale = target.scale;
        a.rotX = target.rotX;
        a.rotY = shortestToFront(a.rotY);
        applyCameraRig(
          cam,
          size.width,
          size.height,
          desiredWorldH,
          worldPerPx,
          target.camDistPx,
          target.vpX,
          target.vpY,
          camCacheRef
        );
        syncOccluders(occluderGroupRef.current, occluderMeshRefs.current, liveOrigin, worldPerPx);
        if (rootRef.current) {
          rootRef.current.position.set(a.posX, a.posY, a.posZ);
          rootRef.current.scale.setScalar(a.scale);
        }
        if (jacketRef.current) jacketRef.current.rotation.set(a.rotX, a.rotY, 0);
        if (shadowPlaneRef.current) shadowPlaneRef.current.position.z = a.posZ - 165;
        syncLight(lightRef.current, a.posX, a.posY, a.posZ, target.rotX > 0.15 ? 1 : 0);
      }

      fl.finishFrames += 1;
      if (fl.finishFrames === 1) {
        setSourceHidden(false);
      } else if (fl.finishFrames >= 3) {
        fl.mode = "idle";
        fl.exitFired = true;
        applyCameraRig(
          cam,
          size.width,
          size.height,
          desiredWorldH,
          worldPerPx,
          camDistPx,
          size.width / 2,
          size.height / 2,
          camCacheRef
        );
        if (occluderGroupRef.current) occluderGroupRef.current.visible = false;
        if (rootRef.current) rootRef.current.visible = false;
        if (shadowMatRef.current) shadowMatRef.current.opacity = 0;
        applyChrome(chrome, 0, 0, 10);
        pRef.current.onExitComplete();
      }
      return;
    }

    if (fl.mode === "enter") {
      const liveOrigin = pRef.current.getOrigin?.() ?? pRef.current.origin;
      if (!fl.from) {
        const start = originToPose(liveOrigin, size.width, size.height, worldPerPx, camDistPx);
        fl.from = {
          x: start.x,
          y: start.y,
          z: start.z,
          scale: start.scale,
          rotX: start.rotX,
          rotY: 0,
          slide: DISC_TUCKED,
          vpX: start.vpX,
          vpY: start.vpY,
          camDistPx: start.camDistPx,
        };
        fl.to = {
          x: 0,
          y: REST_Y,
          z: 0,
          scale: 1,
          rotX: 0,
          rotY: 0,
          slide: DISC_REST,
          vpX: size.width / 2,
          vpY: size.height / 2,
          camDistPx,
        };
      }

      let t = 0;
      if (fl.enterFrames === 0) {
        fl.enterFrames = 1;
        t = 0;
      } else {
        if (fl.enterFrames === 1) {
          fl.enterFrames = 2;
          fl.startMs = now;
          setSourceHidden(true);
        }
        t = Math.max(0, Math.min(1, (now - fl.startMs) / fl.durationMs));
      }

      const e = easeOutQuart(t);
      const discP = Math.max(0, Math.min(1, (t - 0.56) / 0.44));
      const discE = easeOutCubic(discP);
      const f = fl.from;
      const to = fl.to!;

      const vpX = f.vpX + (to.vpX - f.vpX) * e;
      const vpY = f.vpY + (to.vpY - f.vpY) * e;
      const curDistPx = blendCamDistPx(f.camDistPx, to.camDistPx, e);
      applyCameraRig(cam, size.width, size.height, desiredWorldH, worldPerPx, curDistPx, vpX, vpY, camCacheRef);
      syncOccluders(occluderGroupRef.current, occluderMeshRefs.current, liveOrigin, worldPerPx);

      a.posX = f.x + (to.x - f.x) * e;
      a.posY = f.y + (to.y - f.y) * e;
      a.posZ = f.z + (to.z - f.z) * e;
      a.scale = f.scale + (to.scale - f.scale) * e;
      a.rotX = f.rotX + (to.rotX - f.rotX) * e;
      a.rotY = 0;
      a.slide = DISC_TUCKED + (DISC_REST - DISC_TUCKED) * discE;
      lightBlend = f.rotX > 0.15 ? 1 - e : 0;

      const scrimA = easeOutCubic(Math.min(1, t / 0.7));
      const shadowA = easeOutCubic(Math.min(1, t / 0.28));
      const uiA = easeOutCubic(Math.max(0, Math.min(1, (t - 0.35) / 0.55)));
      applyChrome(chrome, scrimA, uiA, (1 - uiA) * 10);
      if (shadowMatRef.current) shadowMatRef.current.opacity = MAX_SHADOW_ALPHA * shadowA;

      if (t >= 1) {
        fl.mode = "idle";
        fl.settledAtMs = now;
        applyCameraRig(
          cam,
          size.width,
          size.height,
          desiredWorldH,
          worldPerPx,
          camDistPx,
          size.width / 2,
          size.height / 2,
          camCacheRef
        );
        if (occluderGroupRef.current) occluderGroupRef.current.visible = false;
        a.posX = 0;
        a.posY = REST_Y;
        a.posZ = 0;
        a.scale = 1;
        a.rotX = 0;
        a.rotY = 0;
        a.targetRotX = 0;
        a.targetRotY = 0;
        a.slide = DISC_REST;
        a.targetSlide = DISC_REST;
        lightBlend = 0;
        applyChrome(chrome, 1, 1, 0);
        if (shadowMatRef.current) shadowMatRef.current.opacity = MAX_SHADOW_ALPHA;
        pRef.current.onEnterComplete();
      }
    } else if (fl.mode === "exit" && fl.from && fl.to) {
      if (fl.startMs === 0) fl.startMs = now;
      const t = Math.max(0, Math.min(1, (now - fl.startMs) / fl.durationMs));
      const e = easeInOutCubic(t);
      const tuckE = easeOutCubic(Math.min(1, t / 0.45));
      const f = fl.from;
      const to = fl.to;

      // Track live crate slot, camera distance, and stopper/neighbor occluders every frame
      const liveOrigin = pRef.current.getOrigin?.();
      if (liveOrigin) {
        const target = originToPose(liveOrigin, size.width, size.height, worldPerPx, camDistPx);
        to.x = target.x;
        to.y = target.y;
        to.z = target.z;
        to.scale = target.scale;
        to.rotX = target.rotX;
        to.vpX = target.vpX;
        to.vpY = target.vpY;
        to.camDistPx = target.camDistPx;
      }
      syncOccluders(occluderGroupRef.current, occluderMeshRefs.current, liveOrigin ?? pRef.current.origin, worldPerPx);

      const vpX = f.vpX + (to.vpX - f.vpX) * e;
      const vpY = f.vpY + (to.vpY - f.vpY) * e;
      const curDistPx = blendCamDistPx(f.camDistPx, to.camDistPx, e);
      applyCameraRig(cam, size.width, size.height, desiredWorldH, worldPerPx, curDistPx, vpX, vpY, camCacheRef);

      a.posX = f.x + (to.x - f.x) * e;
      a.posY = f.y + (to.y - f.y) * e;
      a.posZ = f.z + (to.z - f.z) * e;
      a.scale = f.scale + (to.scale - f.scale) * e;
      a.rotX = f.rotX + (to.rotX - f.rotX) * e;
      a.rotY = f.rotY + (to.rotY - f.rotY) * e;
      a.slide = f.slide + (DISC_TUCKED - f.slide) * tuckE;
      lightBlend = to.rotX > 0.15 ? e : 0;

      const scrimA = 1 - easeOutCubic(Math.min(1, t / 0.85));
      const shadowA = 1 - Math.pow(t, 2.2);
      const uiA = 1 - Math.min(1, t / 0.25);
      applyChrome(chrome, scrimA, uiA, (1 - uiA) * 6);
      if (shadowMatRef.current) shadowMatRef.current.opacity = MAX_SHADOW_ALPHA * shadowA;

      if (t >= 1 && !fl.exitFired) {
        fl.mode = "finishing";
        fl.finishFrames = 0;
        applyChrome(chrome, 0, 0, 10);
        if (shadowMatRef.current) shadowMatRef.current.opacity = 0;
      }
    } else {
      applyCameraRig(
        cam,
        size.width,
        size.height,
        desiredWorldH,
        worldPerPx,
        camDistPx,
        size.width / 2,
        size.height / 2,
        camCacheRef
      );
      if (occluderGroupRef.current) occluderGroupRef.current.visible = false;

      const k = Math.min(1, dt * (a.dragging !== "none" ? 20 : 11));
      const paraRamp = fl.settledAtMs ? Math.min(1, (now - fl.settledAtMs) / 280) : 0;
      const allowParallax = a.dragging === "none" && !a.isBack;
      const paraX = allowParallax ? a.hoverY * 0.032 * paraRamp : 0;
      const paraY = allowParallax ? a.hoverX * 0.038 * paraRamp : 0;

      const showHoverPeek =
        a.dragging === "none" &&
        a.discHovered &&
        !a.suppressDiscHover &&
        a.targetSlide <= DISC_SNAP_MID;
      const goalSlide = showHoverPeek ? DISC_HOVER_PEEK : a.targetSlide;

      a.rotY += (a.targetRotY + paraY - a.rotY) * k;
      a.rotX += (a.targetRotX + paraX - a.rotX) * k;
      a.slide += (goalSlide - a.slide) * Math.min(1, dt * (a.dragging === "disc" ? 24 : 11));

      // Counter-shift horizontally when pulled out right so jacket + vinyl stay centered
      const shift = Math.max(0, (a.slide - DISC_REST) * 0.46);
      const targetPosX = -shift * Math.cos(a.rotY);

      a.posX += (targetPosX - a.posX) * Math.min(1, dt * 11);
      a.posY += (REST_Y - a.posY) * Math.min(1, dt * 11);
      a.posZ += (0 - a.posZ) * Math.min(1, dt * 11);
      a.scale += (1 - a.scale) * Math.min(1, dt * 11);

      a.discSpinVel *= Math.pow(0.08, dt);
      a.discAngle += a.discSpinVel * dt;
    }

    if (rootRef.current) {
      rootRef.current.visible = true;
      rootRef.current.position.set(a.posX, a.posY, a.posZ);
      rootRef.current.scale.setScalar(a.scale);
    }
    if (jacketRef.current) {
      jacketRef.current.rotation.set(a.rotX, a.rotY, 0);
    }
    if (discGroupRef.current) {
      discGroupRef.current.position.set(a.slide, 0, 0);
    }
    if (discSpinRef.current) {
      discSpinRef.current.rotation.z = -a.discAngle;
    }
    if (shadowPlaneRef.current) {
      shadowPlaneRef.current.position.z = a.posZ - 165;
    }
    syncLight(lightRef.current, a.posX, a.posY, a.posZ, lightBlend);

    const backNow = Math.cos(a.rotY) < 0;
    if (backNow !== a.isBack) {
      a.isBack = backNow;
      pRef.current.onSideChange(backNow);
      if (!backNow) setHoverBack(null);
    }
  });

  const startJacketDrag = (e: ThreeEvent<PointerEvent>, backCandidate: BackHit = null) => {
    const fl = flightRef.current;
    if (fl.mode === "exit" || fl.mode === "finishing" || fl.mode === "waiting" || !isLiveRef.current) return;
    e.stopPropagation();
    const a = animRef.current;
    if (fl.mode === "enter") {
      fl.mode = "idle";
      fl.settledAtMs = performance.now();
      const { desiredWorldH, worldPerPx, camDistPx } = cameraMetrics(size.width, size.height, INSPECT_FOV);
      applyCameraRig(
        camera as THREE.PerspectiveCamera,
        size.width,
        size.height,
        desiredWorldH,
        worldPerPx,
        camDistPx,
        size.width / 2,
        size.height / 2,
        camCacheRef
      );
      if (occluderGroupRef.current) occluderGroupRef.current.visible = false;
      a.posZ = 0;
      applyChrome(chrome, 1, 1, 0);
      if (shadowMatRef.current) shadowMatRef.current.opacity = MAX_SHADOW_ALPHA;
      setSourceHidden(true);
    }
    a.dragging = "jacket";
    a.targetRotY = a.rotY;
    dragMeta.current = {
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastT: performance.now(),
      startRotY: a.targetRotY,
      startSlide: a.slide,
      velX: 0,
      moved: 0,
      backCandidate,
    };
    pRef.current.onCursorChange("grabbing");
  };

  const startDiscDrag = (e: ThreeEvent<PointerEvent>) => {
    const fl = flightRef.current;
    if (fl.mode === "exit" || fl.mode === "finishing" || fl.mode === "waiting" || !isLiveRef.current) return;
    e.stopPropagation();
    const a = animRef.current;
    if (fl.mode === "enter") {
      fl.mode = "idle";
      fl.settledAtMs = performance.now();
      const { desiredWorldH, worldPerPx, camDistPx } = cameraMetrics(size.width, size.height, INSPECT_FOV);
      applyCameraRig(
        camera as THREE.PerspectiveCamera,
        size.width,
        size.height,
        desiredWorldH,
        worldPerPx,
        camDistPx,
        size.width / 2,
        size.height / 2,
        camCacheRef
      );
      if (occluderGroupRef.current) occluderGroupRef.current.visible = false;
      a.posZ = 0;
      applyChrome(chrome, 1, 1, 0);
      if (shadowMatRef.current) shadowMatRef.current.opacity = MAX_SHADOW_ALPHA;
      setSourceHidden(true);
    }
    a.dragging = "disc";
    a.suppressDiscHover = false;
    dragMeta.current = {
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastT: performance.now(),
      startRotY: a.targetRotY,
      startSlide: a.slide,
      velX: 0,
      moved: 0,
      backCandidate: null,
    };
    pRef.current.onCursorChange("grabbing");
  };

  const handleBackMove = (e: ThreeEvent<PointerEvent>) => {
    e.stopPropagation();
    if (animRef.current.dragging !== "none" || flightRef.current.mode !== "idle" || !e.uv) return;
    const hit = hitBackCanvas(
      e.uv.x * TEX,
      (1 - e.uv.y) * TEX,
      pRef.current.item,
      scrollRef.current,
      pRef.current.hasNext,
      pRef.current.hasAdd
    );
    setHoverBack((prev) =>
      prev?.row === hit?.row && prev?.action === hit?.action ? prev : hit
    );
    pRef.current.onCursorChange(hit ? "pointer" : "grab");
  };

  const edgeColor = "#bcbab4";
  const innerColor = "#242422";

  return (
    <>
      <ambientLight intensity={1.32} />
      <directionalLight
        ref={lightRef}
        position={[-55, 75, 680]}
        intensity={2.15}
        castShadow
        shadow-mapSize={[1024, 1024]}
        shadow-radius={4}
        shadow-camera-left={-380}
        shadow-camera-right={380}
        shadow-camera-top={400}
        shadow-camera-bottom={-320}
        shadow-camera-near={150}
        shadow-camera-far={1200}
        shadow-bias={-0.0005}
        shadow-normalBias={0.8}
      />
      <directionalLight position={[260, -120, 260]} intensity={0.42} />

      <mesh ref={shadowPlaneRef} position={[0, 0, -165]} renderOrder={-2} receiveShadow raycast={NO_RAYCAST}>
        <planeGeometry args={[5000, 3000]} />
        <shadowMaterial ref={shadowMatRef} transparent opacity={0} depthWrite={false} />
      </mesh>

      {/* Depth-only occluder pool synced to the crate stopper & front neighbors during enter/exit */}
      <group ref={occluderGroupRef} visible={false}>
        {OCCLUDER_INDICES.map((i) => (
          <mesh
            key={i}
            ref={(el) => { occluderMeshRefs.current[i] = el; }}
            visible={false}
            renderOrder={-1}
            raycast={NO_RAYCAST}
          >
            <boxGeometry args={[1, 1, 1]} />
            <meshBasicMaterial colorWrite={false} depthWrite />
          </mesh>
        ))}
      </group>

      <group ref={rootRef} visible={false}>
        <group ref={jacketRef}>
          {/* Sliding vinyl disc housed between the two cards, opening right (+X) */}
          <group
            ref={discGroupRef}
            position={[DISC_TUCKED, 0, 0]}
            onPointerDown={startDiscDrag}
            onPointerOver={(e) => {
              e.stopPropagation();
              const fl = flightRef.current;
              if (fl.mode === "exit" || fl.mode === "finishing") return;
              animRef.current.discHovered = true;
              if (animRef.current.dragging === "none") pRef.current.onCursorChange("ew-resize");
            }}
            onPointerOut={() => {
              animRef.current.discHovered = false;
              animRef.current.suppressDiscHover = false;
              if (animRef.current.dragging === "none") pRef.current.onCursorChange("default");
            }}
          >
            <group ref={discSpinRef}>
              <mesh rotation={[Math.PI / 2, 0, 0]} castShadow receiveShadow>
                <cylinderGeometry args={[DISC_R, DISC_R, DISC_T, 96]} />
                <meshStandardMaterial color="#111110" roughness={0.46} metalness={0.08} />
              </mesh>
              <mesh position={[0, 0, DISC_T / 2 + 0.03]}>
                <circleGeometry args={[DISC_R * 0.996, 96]} />
                <meshStandardMaterial map={grooveTex} roughness={0.38} metalness={0.12} />
              </mesh>
              <mesh position={[0, 0, DISC_T / 2 + 0.06]}>
                <circleGeometry args={[DISC_R * 0.31, 64]} />
                <meshStandardMaterial map={labelTex} roughness={0.82} />
              </mesh>
              <mesh position={[0, 0, DISC_T / 2 + 0.09]} raycast={NO_RAYCAST}>
                <circleGeometry args={[DISC_R * 0.996, 96]} />
                <meshBasicMaterial map={sheenTex} transparent opacity={0.2} depthWrite={false} />
              </mesh>
              <mesh position={[0, 0, -(DISC_T / 2 + 0.03)]} rotation={[0, Math.PI, 0]}>
                <circleGeometry args={[DISC_R * 0.996, 96]} />
                <meshStandardMaterial map={grooveTex} roughness={0.38} metalness={0.12} />
              </mesh>
              <mesh position={[0, 0, -(DISC_T / 2 + 0.06)]} rotation={[0, Math.PI, 0]}>
                <circleGeometry args={[DISC_R * 0.31, 64]} />
                <meshStandardMaterial map={labelTex} roughness={0.82} />
              </mesh>
              <mesh position={[0, 0, -(DISC_T / 2 + 0.09)]} rotation={[0, Math.PI, 0]} raycast={NO_RAYCAST}>
                <circleGeometry args={[DISC_R * 0.996, 96]} />
                <meshBasicMaterial map={sheenTex} transparent opacity={0.2} depthWrite={false} />
              </mesh>
            </group>
          </group>

          {/* Front card */}
          <mesh
            position={[0, 0, (CAVITY + CARD_T) / 2]}
            castShadow
            receiveShadow
            onPointerDown={(e) => startJacketDrag(e)}
            onPointerOver={(e) => {
              e.stopPropagation();
              if (animRef.current.dragging === "none") pRef.current.onCursorChange("grab");
            }}
            onPointerOut={() => {
              if (animRef.current.dragging === "none") pRef.current.onCursorChange("default");
            }}
          >
            <boxGeometry args={[J, J, CARD_T]} />
            <meshStandardMaterial attach="material-0" color={edgeColor} roughness={0.88} />
            <meshStandardMaterial attach="material-1" color={edgeColor} roughness={0.88} />
            <meshStandardMaterial attach="material-2" color={edgeColor} roughness={0.88} />
            <meshStandardMaterial attach="material-3" color={edgeColor} roughness={0.88} />
            <meshStandardMaterial attach="material-4" color="#d6d5d0" roughness={0.85} />
            <meshStandardMaterial attach="material-5" color={innerColor} roughness={0.96} />
          </mesh>
          <mesh position={[0, 0, (CAVITY + CARD_T) / 2 + CARD_T / 2 + 0.08]} receiveShadow raycast={NO_RAYCAST}>
            <planeGeometry args={[J, J]} />
            <meshStandardMaterial map={frontTex} roughness={0.82} />
          </mesh>

          {/* Back card */}
          <mesh
            position={[0, 0, -(CAVITY + CARD_T) / 2]}
            castShadow
            receiveShadow
            onPointerDown={(e) => startJacketDrag(e)}
          >
            <boxGeometry args={[J, J, CARD_T]} />
            <meshStandardMaterial attach="material-0" color={edgeColor} roughness={0.88} />
            <meshStandardMaterial attach="material-1" color={edgeColor} roughness={0.88} />
            <meshStandardMaterial attach="material-2" color={edgeColor} roughness={0.88} />
            <meshStandardMaterial attach="material-3" color={edgeColor} roughness={0.88} />
            <meshStandardMaterial attach="material-4" color={innerColor} roughness={0.96} />
            <meshStandardMaterial attach="material-5" color="#ecebe6" roughness={0.88} />
          </mesh>
          <mesh
            position={[0, 0, -(CAVITY + CARD_T) / 2 - CARD_T / 2 - 0.08]}
            rotation={[0, Math.PI, 0]}
            receiveShadow
            onPointerMove={handleBackMove}
            onPointerOut={() => {
              setHoverBack(null);
              if (animRef.current.dragging === "none") pRef.current.onCursorChange("default");
            }}
            onPointerDown={(e) => {
              const hit = e.uv
                ? hitBackCanvas(
                    e.uv.x * TEX,
                    (1 - e.uv.y) * TEX,
                    pRef.current.item,
                    scrollRef.current,
                    pRef.current.hasNext,
                    pRef.current.hasAdd
                  )
                : null;
              startJacketDrag(e, hit);
            }}
          >
            <planeGeometry args={[J, J]} />
            <meshStandardMaterial map={backTex} roughness={0.88} />
          </mesh>

          {/* Three glued jacket edges (right edge +X stays open for the record) */}
          <mesh position={[-J / 2 + WALL / 2, 0, 0]} castShadow raycast={NO_RAYCAST}>
            <boxGeometry args={[WALL, J, CAVITY]} />
            <meshStandardMaterial color={edgeColor} roughness={0.88} />
          </mesh>
          <mesh position={[0, J / 2 - WALL / 2, 0]} castShadow raycast={NO_RAYCAST}>
            <boxGeometry args={[J - WALL, WALL, CAVITY]} />
            <meshStandardMaterial color={edgeColor} roughness={0.88} />
          </mesh>
          <mesh position={[0, -J / 2 + WALL / 2, 0]} castShadow raycast={NO_RAYCAST}>
            <boxGeometry args={[J - WALL, WALL, CAVITY]} />
            <meshStandardMaterial color={edgeColor} roughness={0.88} />
          </mesh>
        </group>
      </group>
    </>
  );
}

export default function Inspect(p: Props) {
  const { item, origin, getOrigin, onSourceHidden, fmt } = p;

  const [displayItem, setDisplayItem] = useState<InspectItem | null>(item);
  const [phase, setPhase] = useState<InspectPhase>(item ? "enter" : "closed");
  const [openSeq, setOpenSeq] = useState(0);
  const [cursor, setCursor] = useState("default");
  const [scrollTick, setScrollTick] = useState(0);

  const pRef = useRef(p);
  pRef.current = p;

  const wrapRef = useRef<HTMLDivElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const topRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const chrome = useMemo<ChromeRefs>(() => ({ scrim: scrimRef, top: topRef, dock: dockRef }), []);

  const scrollRef = useRef(0);
  const isBackRef = useRef(false);
  const lastDragEndRef = useRef(0);
  const closingRef = useRef(false);
  const prevOpenKeyRef = useRef<string | null>(null);

  const controlRef = useRef<ControlRef>({
    tuckAndExit: () => {},
  });

  const handleSideChange = useCallback((isBack: boolean) => {
    isBackRef.current = isBack;
  }, []);

  const itemKey = item ? `${item.source}:${item.title}:${item.tracks[0]?.id ?? ""}` : null;

  useLayoutEffect(() => {
    if (item && itemKey) {
      const isNewOpen = prevOpenKeyRef.current !== itemKey || closingRef.current;
      prevOpenKeyRef.current = itemKey;
      setDisplayItem(item);
      if (isNewOpen) {
        closingRef.current = false;
        scrollRef.current = 0;
        setScrollTick((t) => t + 1);
        setPhase("enter");
        setOpenSeq((s) => s + 1);
        pRef.current.onPhaseChange?.("enter");
      }
      return;
    }

    if (!closingRef.current) {
      prevOpenKeyRef.current = null;
      setDisplayItem(null);
      setPhase("closed");
      pRef.current.onSourceHidden?.(false);
      pRef.current.onPhaseChange?.("closed");
    }
  }, [item, itemKey]);

  const handleEnterComplete = useCallback(() => {
    setPhase((cur) => {
      if (cur === "enter") {
        pRef.current.onPhaseChange?.("idle");
        return "idle";
      }
      return cur;
    });
  }, []);

  const handleExitComplete = useCallback(() => {
    closingRef.current = false;
    prevOpenKeyRef.current = null;
    setDisplayItem(null);
    setPhase("closed");
    pRef.current.onSourceHidden?.(false);
    pRef.current.onPhaseChange?.("closed");
    pRef.current.onClose();
  }, []);

  const triggerClose = useCallback(() => {
    if (closingRef.current || phase === "closed") return;
    closingRef.current = true;
    setPhase("exit");
    pRef.current.onPhaseChange?.("exit");
    controlRef.current.tuckAndExit();
  }, [phase]);

  useEffect(() => {
    if (phase === "closed") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        triggerClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phase, triggerClose]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el || !displayItem || phase === "closed") return;
    const maxScroll = Math.max(0, displayItem.tracks.length * ROW_H - LIST_VIEW_H);
    const onWheel = (e: WheelEvent) => {
      if (!isBackRef.current || maxScroll <= 0) return;
      e.preventDefault();
      const delta = e.deltaMode === 1 ? e.deltaY * 32 : e.deltaMode === 2 ? e.deltaY * 240 : e.deltaY;
      const next = Math.max(0, Math.min(maxScroll, scrollRef.current + delta * 1.4));
      if (next !== scrollRef.current) {
        scrollRef.current = next;
        setScrollTick((t) => t + 1);
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [displayItem, phase]);

  const activeItem = displayItem ?? EMPTY_ITEM;
  const isLive = phase !== "closed";
  const overlayClass =
    "insp-overlay" +
    (phase === "enter" || phase === "idle" ? " live" : phase === "exit" ? " closing" : "");

  const metaLine = [
    activeItem.artist || "Unknown artist",
    activeItem.kind === "single" ? "CUT" : `${activeItem.tracks.length} track${activeItem.tracks.length === 1 ? "" : "s"}`,
    activeItem.duration ? fmt(activeItem.duration) : "",
  ].filter(Boolean).join(" · ");

  const hasNext = Boolean(p.onPlayTrackNext);
  const hasAdd = Boolean(p.onAddTrackQueue);

  return (
    <div
      className={overlayClass}
      role="dialog"
      aria-modal={isLive}
      aria-hidden={!isLive}
      aria-label={displayItem ? `Inspect ${displayItem.title}` : "Inspect"}
    >
      <div ref={scrimRef} className="insp-scrim">
        <div className="insp-crosshair" />
        <div className="insp-frame" />
      </div>

      <div ref={topRef} className="insp-top">
        <button className="insp-close" onClick={triggerClose}>
          <kbd>ESC</kbd>
          <span>Close</span>
        </button>
      </div>

      <div ref={wrapRef} className="insp-canvas-wrap" style={{ cursor }}>
        <Canvas
          flat
          shadows="percentage"
          dpr={[1, 2]}
          frameloop={isLive ? "always" : "demand"}
          gl={{ alpha: true, antialias: true, powerPreference: "high-performance" }}
          camera={{ fov: INSPECT_FOV, position: [0, 0, 820], near: 10, far: 4000 }}
          onPointerMissed={() => {
            if (!isLive || phase === "exit") return;
            if (performance.now() - lastDragEndRef.current < 180) return;
            triggerClose();
          }}
        >
          <InspectScene
            item={activeItem}
            phase={phase}
            openSeq={openSeq}
            origin={origin ?? null}
            getOrigin={getOrigin}
            onSourceHidden={onSourceHidden}
            fmt={fmt}
            hasNext={hasNext}
            hasAdd={hasAdd}
            scrollRef={scrollRef}
            scrollTick={scrollTick}
            lastDragEndRef={lastDragEndRef}
            chrome={chrome}
            controlRef={controlRef}
            onSideChange={handleSideChange}
            onCursorChange={setCursor}
            onPlayTrack={(tIdx) => pRef.current.onPlay(tIdx)}
            onPlayTrackNext={p.onPlayTrackNext}
            onAddTrackQueue={p.onAddTrackQueue}
            onEnterComplete={handleEnterComplete}
            onExitComplete={handleExitComplete}
          />
        </Canvas>
      </div>

      <div ref={dockRef} className="insp-dock">
        <div className="insp-info">
          <p className="insp-title">{activeItem.title}</p>
          <p className="insp-sub">{metaLine}</p>
        </div>

        <div className="insp-bar">
          <button className="insp-btn insp-btn-play" onClick={() => pRef.current.onPlay(0)}>
            Play
          </button>

          {activeItem.source === "library" && activeItem.inQueue && (
            <span className="insp-status">
              <i />
              In queue
            </span>
          )}
          {activeItem.source === "library" && !activeItem.inQueue && p.onPlayNext && (
            <button className="insp-btn" onClick={() => pRef.current.onPlayNext?.()}>Play next</button>
          )}
          {activeItem.source === "library" && !activeItem.inQueue && p.onAddQueue && (
            <button className="insp-btn" onClick={() => pRef.current.onAddQueue?.()}>+ Queue</button>
          )}
          {activeItem.source === "queue" && !activeItem.isCurrent && p.onRemove && (
            <button className="insp-btn insp-btn-danger" onClick={() => pRef.current.onRemove?.()}>Remove</button>
          )}
        </div>
      </div>
    </div>
  );
}
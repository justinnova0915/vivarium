import { Canvas, useFrame, useThree } from "@react-three/fiber";
import type { ThreeEvent } from "@react-three/fiber";
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import "./queue.css";

export type QueueTrack = {
  id: string;
  key: string;
  title: string;
  artist: string;
  duration: number;
};

export type QueueSleeve = {
  id: string;
  artKey: string;
  kind: "release" | "single";
  title: string;
  artist: string;
  duration: number;
  tracks: QueueTrack[];
  activeTrackIdx: number;
};

export type DiscLaunch = {
  trackId: string;
  x: number;
  y: number;
  size: number;
  slotTopY: number;
};

export type DropTarget = {
  trackId: string;
  x: number;
  y: number;
  size: number;
};

export type PendingDrop = {
  seq: number;
  ids: string[];
};

type RepeatMode = "off" | "all" | "one";
type Orientation = "vertical" | "horizontal";

type SleeveAnim = {
  pos: number;
  rotX: number;
  rotY: number;
  tz: number;
  discPeek: number;
};

type SleeveAnimMap = Map<string, SleeveAnim>;
type ExtractState = { id: string; elapsed: number; fired: boolean };
type IdSet = Set<string>;

type Props = {
  open: boolean;
  items: QueueSleeve[];
  idx: number;
  arts: Record<string, string>;
  repeat: RepeatMode;
  liveFrac: number;
  orientation?: Orientation;
  variant?: "tray" | "embedded";
  title?: string;
  emptyText?: string;
  activeOnPlatterId?: string | null;
  flyingId?: string | null;
  hiddenSleeveIds?: string[];
  pendingDrop?: PendingDrop | null;
  onDropTargets?: (seq: number, targets: DropTarget[]) => void;
  fmt: (s: number) => string;
  onJump: (i: number, trackIdx?: number) => void;
  onQueueSingle?: (track: QueueTrack, artKey: string) => void;
  onExtractStart?: (i: number, trackIdx?: number) => void;
  onLaunch?: (i: number, origin: DiscLaunch) => void;
  onRemove: (i: number) => void;
  onReorder: (from: number, to: number) => void;
  onShuffle: () => void;
  onCycleRepeat: () => void;
  onClear: () => void;
};

const W = 256;
const H = 256;
const HIT_CROSS_PAD = 24;
const THICK_V = 14;
const THICK_H = 12;
const STEP_V = 24;
const GAP_H = 20;
const STEP_H_FLAT = W + GAP_H;
const GAP = 8;
const TOP_PAD = 28;
const LEFT_PAD_H = 24;
const H_WORLD_H = H + 32;
const FOV = 28;
const DEG = Math.PI / 180;
const H_MAX_HALF_ANGLE = 8 * DEG;
const DISC_R = W * 0.45;
const WHEEL_STEP = 45;
const MAX_FLY_FRAME = 4;

// vertical deep crate enclosure dimensions
const BACK_CLEAR = 18;
const RAIL_H = 3;
const FLOOR_Z_V = H + RAIL_H;
const RAIL_OFFSET = 74;
const BOOKEND_THICK = 14;
const BOOKEND_GAP = 4;
const BOOKEND_H_V = H - 14;

// horizontal shallow face-up display tray dimensions
const FLAT_BIN_DEPTH = 48;
const FLAT_REST_Z = -FLAT_BIN_DEPTH + RAIL_H + THICK_H / 2;
const FLAT_HOVER_Z = -18;
const FLAT_BOOKEND_H = 38;
const FLAT_DISC_PEEK = 46;

// back-cover liner card tracklist layout (256x256 local coords)
const BACK_HEAD_Y = 44;
const BACK_ROW_H = 21;
const BACK_MAX_ROWS = 9;

const Z_PLANE = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
const TMP_PT = new THREE.Vector3();
const TMP_SLOT = new THREE.Vector3();
const TMP_DISC = new THREE.Vector3();
const TMP_EDGE = new THREE.Vector3();
const NO_RAYCAST = () => null;

const frontExtentV = (rx: number) => H * Math.cos(rx) + (THICK_V / 2) * Math.sin(rx);
const backExtentV = (rx: number) => (THICK_V / 2) * Math.sin(rx);

const horizontalDist = (worldW: number, worldH: number) =>
  Math.max(
    worldH / 2 / Math.tan((FOV * DEG) / 2),
    worldW / 2 / Math.tan(H_MAX_HALF_ANGLE)
  );

const horizontalContentSpan = (count: number) =>
  LEFT_PAD_H +
  Math.max(0, count - 1) * STEP_H_FLAT +
  W +
  Math.max(BOOKEND_GAP, FLAT_DISC_PEEK + 6) +
  BOOKEND_THICK +
  28;

const prefersReducedMotion = () =>
  typeof window !== "undefined" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/* ---------- shared procedural textures ---------- */
function makeGrooveTex() {
  const c = document.createElement("canvas");
  c.width = c.height = 512;
  const g = c.getContext("2d")!;
  g.fillStyle = "#141413";
  g.fillRect(0, 0, 512, 512);
  for (let r = 84; r < 250; r += 3) {
    g.strokeStyle = r % 6 === 0 ? "#1f1f1d" : "#161615";
    g.lineWidth = 1.2;
    g.beginPath();
    g.arc(256, 256, r, 0, Math.PI * 2);
    g.stroke();
  }
  g.strokeStyle = "rgba(255,255,255,0.1)";
  g.lineWidth = 2;
  g.beginPath();
  g.arc(256, 256, 253, 0, Math.PI * 2);
  g.stroke();
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

function makeFloorTex(isH: boolean) {
  const c = document.createElement("canvas");
  if (isH) {
    c.width = 512;
    c.height = 256;
    const g = c.getContext("2d")!;
    g.fillStyle = "#b4b3ad";
    g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = "rgba(23,23,22,0.18)";
    g.fillRect(0, 0, 2, c.height);
    g.fillStyle = "rgba(255,255,255,0.22)";
    g.fillRect(2, 0, 1.5, c.height);
    g.fillStyle = "rgba(23,23,22,0.36)";
    g.fillRect(0, 0, 3, 12);
    g.fillRect(0, c.height - 12, 3, 12);
  } else {
    c.width = 256;
    c.height = STEP_V * 2;
    const g = c.getContext("2d")!;
    g.fillStyle = "#b4b3ad";
    g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = "rgba(23,23,22,0.14)";
    g.fillRect(0, 0, c.width, 1.5);
    g.fillStyle = "rgba(255,255,255,0.2)";
    g.fillRect(0, 1.5, c.width, 1);
    g.fillStyle = "rgba(23,23,22,0.34)";
    g.fillRect(0, 0, 10, 2);
    g.fillRect(c.width - 10, 0, 10, 2);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = isH ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  t.wrapT = isH ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
  t.anisotropy = 4;
  return t;
}

function makeWallSlotTex(isH: boolean) {
  const c = document.createElement("canvas");
  if (isH) {
    c.width = 256;
    c.height = 96;
    const g = c.getContext("2d")!;
    g.fillStyle = "#bfbeb8";
    g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = "rgba(23,23,22,0.2)";
    g.fillRect(0, 0, 2, c.height);
    g.fillStyle = "rgba(255,255,255,0.22)";
    g.fillRect(2, 0, 1.5, c.height);
  } else {
    c.width = 128;
    c.height = STEP_V * 2;
    const g = c.getContext("2d")!;
    g.fillStyle = "#bfbeb8";
    g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = "rgba(23,23,22,0.18)";
    g.fillRect(0, 0, c.width, 1.5);
    g.fillStyle = "rgba(255,255,255,0.22)";
    g.fillRect(0, 1.5, c.width, 1);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = isH ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  t.wrapT = isH ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
  t.anisotropy = 4;
  return t;
}

function trimText(g: CanvasRenderingContext2D, text: string, maxW: number) {
  if (g.measureText(text).width <= maxW) return text;
  let s = text;
  while (s.length > 1 && g.measureText(s + "…").width > maxW) s = s.slice(0, -1);
  return s + "…";
}

function drawCroppedArt(g: CanvasRenderingContext2D, img: HTMLImageElement | null, fallbackTitle: string) {
  g.fillStyle = "#d6d5d0";
  g.fillRect(0, 0, W, H);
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
    g.drawImage(img, sx, sy, sw, sh, 0, 0, W, H);
  } else {
    g.fillStyle = "rgba(23,23,22,0.16)";
    g.font = "700 58px 'Helvetica Neue', Helvetica, Arial, sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText(fallbackTitle.slice(0, 2).toUpperCase(), W / 2, H / 2 - 12);
  }
}

/* ---------- vertical mode: top-edge spine texture (+Y face) ---------- */
function drawTopEdge(
  c: HTMLCanvasElement,
  p: { i: number; item: QueueSleeve; durText: string; isNow: boolean; isHovered: boolean }
) {
  const S = 3;
  if (c.width !== W * S || c.height !== THICK_V * S) {
    c.width = W * S;
    c.height = THICK_V * S;
  }
  const g = c.getContext("2d")!;
  g.setTransform(S, 0, 0, S, 0, 0);

  g.fillStyle = p.isNow ? "#ff4f1f" : "#ecebe6";
  g.fillRect(0, 0, W, THICK_V);

  g.fillStyle = "#262624";
  g.fillRect(4, 1.5, W - 8, 1.5);

  g.strokeStyle = p.isHovered ? "#171716" : "rgba(23,23,22,0.28)";
  g.lineWidth = 0.75;
  g.strokeRect(0.375, 0.375, W - 0.75, THICK_V - 0.75);

  const ty = 8.8;
  g.fillStyle = p.isNow ? "rgba(23,23,22,0.9)" : "rgba(23,23,22,0.55)";
  g.font = "700 9px 'Helvetica Neue', Helvetica, Arial, sans-serif";
  g.textAlign = "left";
  g.textBaseline = "middle";
  g.fillText(String(p.i + 1).padStart(2, "0"), 7, ty);

  const rightEdge = p.isNow ? W - 7 : W - 20;
  g.fillStyle = p.isNow ? "rgba(23,23,22,0.75)" : "rgba(23,23,22,0.55)";
  g.font = "400 8.5px 'Helvetica Neue', Helvetica, Arial, sans-serif";
  g.textAlign = "right";
  const tag = p.item.kind === "single" ? "CUT" : `${p.item.tracks.length}T`;
  g.fillText(`${tag} · ${p.durText}`, rightEdge, ty);

  if (!p.isNow) {
    g.fillStyle = p.isHovered ? "rgba(23,23,22,0.85)" : "rgba(23,23,22,0.52)";
    g.font = "400 11px 'Helvetica Neue', Helvetica, Arial, sans-serif";
    g.textAlign = "center";
    g.fillText("×", W - 11, ty - 0.4);
  }

  g.fillStyle = "#171716";
  g.font = "600 9px 'Helvetica Neue', Helvetica, Arial, sans-serif";
  g.textAlign = "left";
  g.fillText(trimText(g, p.item.title, rightEdge - 78), 24, ty);
}

/* ---------- front cover face texture ---------- */
function drawCoverFace(
  c: HTMLCanvasElement,
  p: {
    i: number;
    item: QueueSleeve;
    durText: string;
    isNow: boolean;
    isHovered: boolean;
    isRemoveHovered: boolean;
    flatMode: boolean;
    img: HTMLImageElement | null;
  }
) {
  const S = 2;
  if (c.width !== W * S || c.height !== H * S) {
    c.width = W * S;
    c.height = H * S;
  }
  const g = c.getContext("2d")!;
  g.setTransform(S, 0, 0, S, 0, 0);

  drawCroppedArt(g, p.img, p.item.title);

  if (p.flatMode) {
    g.fillStyle = "rgba(23,23,22,0.42)";
    g.fillRect(W - 2.5, 4, 2.5, H - 8);
  }

  const grad = g.createLinearGradient(0, H - 84, 0, H);
  grad.addColorStop(0, "rgba(23,23,22,0)");
  grad.addColorStop(0.5, "rgba(23,23,22,0.62)");
  grad.addColorStop(1, "rgba(23,23,22,0.94)");
  g.fillStyle = grad;
  g.fillRect(0, H - 84, W, 84);

  // Top-left badge (index + CUT/LP tag)
  if (p.flatMode) {
    g.fillStyle = p.isNow ? "#ff4f1f" : "rgba(23,23,22,0.84)";
    g.fillRect(8, 8, 30, 22);
    g.fillStyle = p.isNow ? "#171716" : "#f4f3ef";
    g.font = "700 12px 'Helvetica Neue', Helvetica, Arial, sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText(String(p.i + 1).padStart(2, "0"), 23, 19.5);
  }

  if (p.item.kind === "single") {
    const bx = p.flatMode ? 42 : 8;
    g.fillStyle = "#e8e7e3";
    g.fillRect(bx, 8, 36, 22);
    g.fillStyle = "#171716";
    g.font = "700 10px 'Helvetica Neue', Helvetica, Arial, sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText("CUT", bx + 18, 19.5);
  }

  // Subtle top-right flip cue for multi-track releases (click or right-click to flip)
  const canFlip = p.item.tracks.length > 1;
  if (canFlip && p.isHovered) {
    const fx = !p.isNow && p.flatMode ? W - 64 : W - 36;
    g.fillStyle = "rgba(23,23,22,0.82)";
    g.fillRect(fx, 8, 28, 22);
    g.fillStyle = "#f4f3ef";
    g.font = "700 9.5px 'Helvetica Neue', Helvetica, Arial, sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText("↺", fx + 14, 19.5);
  }

  // Top-right remove button on non-active flat covers
  if (p.flatMode && !p.isNow) {
    g.fillStyle = p.isRemoveHovered
      ? "#ff4f1f"
      : p.isHovered
        ? "rgba(23,23,22,0.86)"
        : "rgba(23,23,22,0.52)";
    g.fillRect(W - 34, 8, 26, 26);
    g.fillStyle = p.isRemoveHovered ? "#171716" : "#f4f3ef";
    g.font = "500 18px 'Helvetica Neue', Helvetica, Arial, sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText("×", W - 21, 20.5);
  }

  g.fillStyle = "#f4f3ef";
  g.textAlign = "left";
  g.textBaseline = "alphabetic";
  g.font = p.flatMode ? "600 15px 'Helvetica Neue', Helvetica, Arial, sans-serif" : "600 12px 'Helvetica Neue', Helvetica, Arial, sans-serif";
  g.fillText(trimText(g, p.item.title, W - 24), 12, p.flatMode ? H - 30 : H - 22);

  g.fillStyle = "rgba(244,243,239,0.82)";
  g.font = p.flatMode ? "400 12.5px 'Helvetica Neue', Helvetica, Arial, sans-serif" : "400 11px 'Helvetica Neue', Helvetica, Arial, sans-serif";
  g.textAlign = "right";
  const rightMeta = p.item.kind === "release" && p.item.tracks.length > 1
    ? `${p.item.tracks.length} TRK · ${p.durText}`
    : p.durText;
  g.fillText(rightMeta, W - 12, p.flatMode ? H - 12 : H - 9);

  g.textAlign = "left";
  g.fillText(trimText(g, p.item.artist || "Unknown artist", W - 104), 12, p.flatMode ? H - 12 : H - 9);

  g.strokeStyle = p.isNow ? "#ff4f1f" : p.isHovered ? "#171716" : "rgba(23,23,22,0.32)";
  g.lineWidth = p.isNow ? 4 : p.isHovered ? 2.5 : 1.5;
  const inset = g.lineWidth / 2;
  g.strokeRect(inset, inset, W - g.lineWidth, H - g.lineWidth);
}

/* ---------- procedural back-cover liner card tracklist (material-5) ---------- */
function drawBackFace(
  c: HTMLCanvasElement,
  p: {
    item: QueueSleeve;
    isNow: boolean;
    fmt: (s: number) => string;
    hoveredRow: number | null;
  }
) {
  const S = 2;
  if (c.width !== W * S || c.height !== H * S) {
    c.width = W * S;
    c.height = H * S;
  }
  const g = c.getContext("2d")!;
  g.setTransform(S, 0, 0, S, 0, 0);

  // Matte off-white liner card stock
  g.fillStyle = "#ecebe6";
  g.fillRect(0, 0, W, H);

  // Header band
  g.fillStyle = "#171716";
  g.fillRect(0, 0, W, 38);
  g.fillStyle = "#e8e7e3";
  g.textAlign = "left";
  g.textBaseline = "alphabetic";
  g.font = "700 11px 'Helvetica Neue', Helvetica, Arial, sans-serif";
  g.fillText(trimText(g, p.item.title.toUpperCase(), W - 62), 10, 17);
  g.fillStyle = "rgba(232,231,227,0.68)";
  g.font = "400 9.5px 'Helvetica Neue', Helvetica, Arial, sans-serif";
  g.fillText(
    trimText(g, `${p.item.artist || "Unknown artist"} · ${p.item.tracks.length} TRK`, W - 62),
    10,
    30
  );

  // Top-right flip-back button
  g.fillStyle = "#2d2d2a";
  g.fillRect(W - 44, 8, 36, 22);
  g.fillStyle = "#e8e7e3";
  g.font = "700 9.5px 'Helvetica Neue', Helvetica, Arial, sans-serif";
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText("FRONT", W - 26, 19);

  // Numbered tracklist rows
  const rows = p.item.tracks.slice(0, BACK_MAX_ROWS);
  rows.forEach((tr, r) => {
    const ry = BACK_HEAD_Y + r * BACK_ROW_H;
    const isActiveRow = p.isNow && r === p.item.activeTrackIdx;
    const isHov = p.hoveredRow === r;

    if (isActiveRow) {
      g.fillStyle = "#ff4f1f";
      g.fillRect(6, ry, W - 12, BACK_ROW_H - 1);
    } else if (isHov) {
      g.fillStyle = "rgba(23,23,22,0.08)";
      g.fillRect(6, ry, W - 12, BACK_ROW_H - 1);
    }

    // thin hairline divider
    g.fillStyle = "rgba(23,23,22,0.12)";
    g.fillRect(8, ry + BACK_ROW_H - 1, W - 16, 1);

    const mid = ry + BACK_ROW_H / 2;
    g.textBaseline = "middle";

    g.fillStyle = isActiveRow ? "#171716" : "rgba(23,23,22,0.52)";
    g.font = "700 9px 'Helvetica Neue', Helvetica, Arial, sans-serif";
    g.textAlign = "left";
    g.fillText(String(r + 1).padStart(2, "0"), 10, mid);

    g.fillStyle = "#171716";
    g.font = isActiveRow ? "700 9.5px 'Helvetica Neue', Helvetica, Arial, sans-serif" : "500 9.5px 'Helvetica Neue', Helvetica, Arial, sans-serif";
    g.fillText(trimText(g, tr.title, W - 96), 27, mid);

    g.fillStyle = isActiveRow ? "rgba(23,23,22,0.8)" : "rgba(23,23,22,0.52)";
    g.font = "400 8.5px 'Helvetica Neue', Helvetica, Arial, sans-serif";
    g.textAlign = "right";
    g.fillText(tr.duration ? p.fmt(tr.duration) : "--:--", W - 30, mid);

    // + standalone single CUT button
    g.fillStyle = isHov ? "#171716" : "rgba(23,23,22,0.45)";
    g.font = "700 11px 'Helvetica Neue', Helvetica, Arial, sans-serif";
    g.textAlign = "center";
    g.fillText("+", W - 17, mid);
  });

  if (p.item.tracks.length > BACK_MAX_ROWS) {
    g.fillStyle = "rgba(23,23,22,0.5)";
    g.font = "500 9px 'Helvetica Neue', Helvetica, Arial, sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText(`+${p.item.tracks.length - BACK_MAX_ROWS} MORE TRACKS`, W / 2, H - 11);
  }

  g.strokeStyle = p.isNow ? "#ff4f1f" : "rgba(23,23,22,0.32)";
  g.lineWidth = p.isNow ? 4 : 1.5;
  const inset = g.lineWidth / 2;
  g.strokeRect(inset, inset, W - g.lineWidth, H - g.lineWidth);
}

/* ---------- camera rig + unclipped shadow light tracking ---------- */
function CameraRig({ scrollRef, isH }: { scrollRef: React.MutableRefObject<number>; isH: boolean }) {
  const { camera, size, scene } = useThree();
  const lightRef = useRef<THREE.DirectionalLight | null>(null);

  useEffect(() => {
    const light = lightRef.current;
    if (!light) return;
    scene.add(light.target);
    return () => {
      scene.remove(light.target);
    };
  }, [scene]);

  useFrame(() => {
    const cam = camera as THREE.PerspectiveCamera;
    const worldH = isH ? H_WORLD_H : size.height;
    const unitPx = isH ? size.height / H_WORLD_H : 1;
    const worldW = isH ? size.width / unitPx : size.width;

    const dist = isH
      ? horizontalDist(worldW, worldH)
      : worldH / 2 / Math.tan((FOV * DEG) / 2);

    const targetFov = isH ? (2 * Math.atan(worldH / 2 / dist)) / DEG : FOV;
    const targetNear = isH ? Math.max(10, dist - 600) : 10;
    const targetFar = isH ? dist + 1000 : 4000;

    if (
      Math.abs(cam.fov - targetFov) > 0.001 ||
      Math.abs(cam.near - targetNear) > 0.5 ||
      Math.abs(cam.far - targetFar) > 0.5
    ) {
      cam.fov = targetFov;
      cam.near = targetNear;
      cam.far = targetFar;
      cam.updateProjectionMatrix();
    }

    if (isH) {
      cam.position.x += (scrollRef.current - cam.position.x) * 0.22;
      cam.position.y = 0;
      cam.position.z = dist;
      cam.lookAt(cam.position.x, 0, 0);
    } else {
      cam.position.x = 0;
      cam.position.y += (-scrollRef.current - cam.position.y) * 0.22;
      cam.position.z = dist;
      cam.lookAt(0, cam.position.y, 0);
    }

    const light = lightRef.current;
    if (light) {
      if (isH) {
        light.position.set(cam.position.x - 180, 260, 520);
        light.target.position.set(cam.position.x, 0, 0);
      } else {
        light.position.set(-300, cam.position.y + 400, 500);
        light.target.position.set(0, cam.position.y, 0);
      }
      light.target.updateMatrixWorld();

      const sCam = light.shadow.camera;
      const wantLeft = isH ? -worldW * 0.65 : -350;
      const wantRight = isH ? worldW * 0.65 : 350;
      const wantTop = isH ? 360 : 800;
      const wantBottom = isH ? -360 : -800;
      if (
        Math.abs(sCam.left - wantLeft) > 1 ||
        Math.abs(sCam.right - wantRight) > 1 ||
        sCam.top !== wantTop ||
        sCam.bottom !== wantBottom
      ) {
        sCam.left = wantLeft;
        sCam.right = wantRight;
        sCam.top = wantTop;
        sCam.bottom = wantBottom;
        sCam.updateProjectionMatrix();
      }
    }
  });

  return (
    <directionalLight
      ref={lightRef}
      position={isH ? [-180, 260, 520] : [-300, 400, 500]}
      intensity={2.05}
      castShadow
      shadow-mapSize={[2048, 2048]}
      shadow-camera-left={isH ? -1600 : -350}
      shadow-camera-right={isH ? 1600 : 350}
      shadow-camera-top={isH ? 360 : 800}
      shadow-camera-bottom={isH ? -360 : -800}
      shadow-camera-near={50}
      shadow-camera-far={2400}
      shadow-bias={-0.0005}
      shadow-normalBias={1}
    />
  );
}

/* ---------- machined physical record bin & sliding follower clamp ---------- */
function BinCrate({ count, isH, bookendRef }: { count: number; isH: boolean; bookendRef: React.MutableRefObject<THREE.Group | null> }) {
  const { size } = useThree();
  const baseFloorTex = useMemo(() => makeFloorTex(isH), [isH]);
  const baseWallTex = useMemo(() => makeWallSlotTex(isH), [isH]);

  useEffect(() => () => {
    baseFloorTex.dispose();
    baseWallTex.dispose();
  }, [baseFloorTex, baseWallTex]);

  const unitPx = isH ? size.height / H_WORLD_H : 1;
  const worldW = isH ? size.width / unitPx : size.width;
  const worldH = isH ? H_WORLD_H : size.height;

  const slotStep = isH ? STEP_H_FLAT : STEP_V;
  const visibleSpan = isH ? worldW : worldH;
  const minVisibleSlots = Math.ceil((visibleSpan + 600) / slotStep);
  const slotCount = isH ? Math.max(16, count + 4, minVisibleSlots) : Math.max(48, count + 24, minVisibleSlots);
  const slotLen = slotCount * slotStep;

  useEffect(() => {
    if (isH) {
      baseFloorTex.repeat.set(slotCount, 1);
      baseWallTex.repeat.set(slotCount, 1);
    } else {
      baseFloorTex.repeat.set(1, slotCount);
      baseWallTex.repeat.set(1, slotCount);
    }
    baseFloorTex.needsUpdate = true;
    baseWallTex.needsUpdate = true;
  }, [baseFloorTex, baseWallTex, isH, slotCount]);

  const rimColor = "#d4d3cd";
  const innerColor = "#c2c1bb";
  const railColor = "#9e9d97";
  const channelColor = "#5c5b56";

  if (isH) {
    const leftOriginX = -worldW / 2 + LEFT_PAD_H;
    const backInnerX = leftOriginX - GAP_H / 2;
    const backLeftX = -worldW / 2;
    const backThick = Math.max(8, backInnerX - backLeftX);
    const innerHalfH = H / 2 + 6;
    const innerH = innerHalfH * 2;
    const wallThick = Math.max(8, worldH / 2 - innerHalfH);
    const binEndX = backInnerX + slotLen;
    const fullLen = binEndX - backLeftX;
    const fullCenterX = (backLeftX + binEndX) / 2;
    const slotCenterX = backInnerX + slotLen / 2;
    const restRearX = leftOriginX + Math.max(0, count - 1) * STEP_H_FLAT + W + BOOKEND_GAP;

    return (
      <group>
        <mesh position={[fullCenterX, 0, -FLAT_BIN_DEPTH - 1]} receiveShadow raycast={NO_RAYCAST}>
          <boxGeometry args={[fullLen, innerH + wallThick * 2, 2]} />
          <meshStandardMaterial color="#aeada7" roughness={0.92} />
        </mesh>
        <mesh position={[slotCenterX, 0, -FLAT_BIN_DEPTH + 0.08]} receiveShadow raycast={NO_RAYCAST}>
          <planeGeometry args={[slotLen, innerH]} />
          <meshStandardMaterial map={baseFloorTex} roughness={0.92} />
        </mesh>
        {[-RAIL_OFFSET, RAIL_OFFSET].map((ry) => (
          <group key={ry} position={[fullCenterX, ry, -FLAT_BIN_DEPTH + RAIL_H / 2]}>
            <mesh castShadow receiveShadow raycast={NO_RAYCAST}>
              <boxGeometry args={[fullLen, 10, RAIL_H]} />
              <meshStandardMaterial color={railColor} roughness={0.62} metalness={0.22} />
            </mesh>
            <mesh position={[0, 0, RAIL_H / 2 + 0.05]} raycast={NO_RAYCAST}>
              <planeGeometry args={[fullLen, 2.2]} />
              <meshBasicMaterial color={channelColor} />
            </mesh>
          </group>
        ))}
        <mesh position={[fullCenterX, innerHalfH + wallThick / 2, -FLAT_BIN_DEPTH / 2]} castShadow receiveShadow raycast={NO_RAYCAST}>
          <boxGeometry args={[fullLen, wallThick, FLAT_BIN_DEPTH]} />
          <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-1" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-2" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-3" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-4" color={rimColor} roughness={0.8} />
          <meshStandardMaterial attach="material-5" color={innerColor} roughness={0.9} />
        </mesh>
        <mesh position={[fullCenterX, -(innerHalfH + wallThick / 2), -FLAT_BIN_DEPTH / 2]} castShadow receiveShadow raycast={NO_RAYCAST}>
          <boxGeometry args={[fullLen, wallThick, FLAT_BIN_DEPTH]} />
          <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-1" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-2" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-3" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-4" color={rimColor} roughness={0.8} />
          <meshStandardMaterial attach="material-5" color={innerColor} roughness={0.9} />
        </mesh>
        <mesh position={[slotCenterX, innerHalfH - 0.15, -FLAT_BIN_DEPTH / 2]} rotation={[Math.PI / 2, 0, 0]} receiveShadow raycast={NO_RAYCAST}>
          <planeGeometry args={[slotLen, FLAT_BIN_DEPTH]} />
          <meshStandardMaterial map={baseWallTex} roughness={0.9} />
        </mesh>
        <mesh position={[slotCenterX, -innerHalfH + 0.15, -FLAT_BIN_DEPTH / 2]} rotation={[-Math.PI / 2, 0, 0]} receiveShadow raycast={NO_RAYCAST}>
          <planeGeometry args={[slotLen, FLAT_BIN_DEPTH]} />
          <meshStandardMaterial map={baseWallTex} roughness={0.9} />
        </mesh>
        <mesh position={[backInnerX - backThick / 2, 0, -FLAT_BIN_DEPTH / 2]} castShadow receiveShadow raycast={NO_RAYCAST}>
          <boxGeometry args={[backThick, innerH + wallThick * 2, FLAT_BIN_DEPTH]} />
          <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-1" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-2" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-3" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-4" color={rimColor} roughness={0.8} />
          <meshStandardMaterial attach="material-5" color={innerColor} roughness={0.9} />
        </mesh>
        <mesh position={[backInnerX, 0, 0.25]} raycast={NO_RAYCAST}>
          <planeGeometry args={[1, innerH + 2]} />
          <meshBasicMaterial color="#171716" transparent opacity={0.28} />
        </mesh>
        <mesh position={[fullCenterX, innerHalfH, 0.25]} raycast={NO_RAYCAST}>
          <planeGeometry args={[fullLen, 1]} />
          <meshBasicMaterial color="#171716" transparent opacity={0.28} />
        </mesh>
        <mesh position={[fullCenterX, -innerHalfH, 0.25]} raycast={NO_RAYCAST}>
          <planeGeometry args={[fullLen, 1]} />
          <meshBasicMaterial color="#171716" transparent opacity={0.28} />
        </mesh>
        <mesh position={[binEndX + wallThick / 2, 0, -FLAT_BIN_DEPTH / 2]} castShadow receiveShadow raycast={NO_RAYCAST}>
          <boxGeometry args={[wallThick, innerH + wallThick * 2, FLAT_BIN_DEPTH]} />
          <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-1" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-2" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-3" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-4" color={rimColor} roughness={0.8} />
          <meshStandardMaterial attach="material-5" color={innerColor} roughness={0.9} />
        </mesh>
        {count > 0 && (
          <group ref={(el) => { bookendRef.current = el; }} position={[restRearX + BOOKEND_THICK / 2, 0, -FLAT_BIN_DEPTH + RAIL_H + FLAT_BOOKEND_H / 2]}>
            <mesh castShadow receiveShadow raycast={NO_RAYCAST}>
              <boxGeometry args={[BOOKEND_THICK, innerH - 4, FLAT_BOOKEND_H]} />
              <meshStandardMaterial attach="material-0" color="#3d3d3a" roughness={0.76} />
              <meshStandardMaterial attach="material-1" color="#2e2e2b" roughness={0.9} />
              <meshStandardMaterial attach="material-2" color="#363633" roughness={0.8} />
              <meshStandardMaterial attach="material-3" color="#363633" roughness={0.8} />
              <meshStandardMaterial attach="material-4" color="#454541" roughness={0.72} />
              <meshStandardMaterial attach="material-5" color="#2c2c29" roughness={0.88} />
            </mesh>
            <mesh position={[0, 0, FLAT_BOOKEND_H / 2 + 0.12]} raycast={NO_RAYCAST}>
              <planeGeometry args={[1, innerH - 6]} />
              <meshBasicMaterial color="#ffffff" transparent opacity={0.18} />
            </mesh>
            <mesh position={[0, 0, FLAT_BOOKEND_H / 2 + 0.18]} raycast={NO_RAYCAST}>
              <planeGeometry args={[4, 72]} />
              <meshBasicMaterial color="#1f1f1d" />
            </mesh>
          </group>
        )}
      </group>
    );
  }

  // vertical mode
  const topOriginY = size.height / 2 - TOP_PAD;
  const backInnerY = topOriginY + BACK_CLEAR;
  const backTopY = size.height / 2;
  const backThick = Math.max(8, backTopY - backInnerY);
  const innerHalfW = W / 2 + 4;
  const innerW = innerHalfW * 2;
  const wallThick = Math.max(8, size.width / 2 - innerHalfW);
  const slotTopY = topOriginY + STEP_V / 2;
  const binBottomY = slotTopY - slotLen;
  const fullLen = backTopY - binBottomY;
  const fullCenterY = (backTopY + binBottomY) / 2;
  const slotCenterY = slotTopY - slotLen / 2;
  const restRearY = topOriginY - Math.max(0, count - 1) * STEP_V - THICK_V / 2 - BOOKEND_GAP;

  return (
    <group>
      <mesh position={[0, fullCenterY, -FLOOR_Z_V - 1]} receiveShadow raycast={NO_RAYCAST}>
        <boxGeometry args={[innerW + wallThick * 2, fullLen, 2]} />
        <meshStandardMaterial color="#aeada7" roughness={0.92} />
      </mesh>
      <mesh position={[0, slotCenterY, -FLOOR_Z_V + 0.08]} receiveShadow raycast={NO_RAYCAST}>
        <planeGeometry args={[innerW, slotLen]} />
        <meshStandardMaterial map={baseFloorTex} roughness={0.92} />
      </mesh>
      {[-RAIL_OFFSET, RAIL_OFFSET].map((rx) => (
        <group key={rx} position={[rx, fullCenterY, -FLOOR_Z_V + RAIL_H / 2]}>
          <mesh castShadow receiveShadow raycast={NO_RAYCAST}>
            <boxGeometry args={[10, fullLen, RAIL_H]} />
            <meshStandardMaterial color={railColor} roughness={0.62} metalness={0.22} />
          </mesh>
          <mesh position={[0, 0, RAIL_H / 2 + 0.05]} raycast={NO_RAYCAST}>
            <planeGeometry args={[2.2, fullLen]} />
            <meshBasicMaterial color={channelColor} />
          </mesh>
        </group>
      ))}
      <mesh position={[-(innerHalfW + wallThick / 2), fullCenterY, -FLOOR_Z_V / 2]} castShadow receiveShadow raycast={NO_RAYCAST}>
        <boxGeometry args={[wallThick, fullLen, FLOOR_Z_V]} />
        <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-1" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-2" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-3" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-4" color={rimColor} roughness={0.8} />
        <meshStandardMaterial attach="material-5" color={innerColor} roughness={0.9} />
      </mesh>
      <mesh position={[innerHalfW + wallThick / 2, fullCenterY, -FLOOR_Z_V / 2]} castShadow receiveShadow raycast={NO_RAYCAST}>
        <boxGeometry args={[wallThick, fullLen, FLOOR_Z_V]} />
        <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-1" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-2" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-3" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-4" color={rimColor} roughness={0.8} />
        <meshStandardMaterial attach="material-5" color={innerColor} roughness={0.9} />
      </mesh>
      <mesh position={[-innerHalfW + 0.15, slotCenterY, -FLOOR_Z_V / 2]} rotation={[0, Math.PI / 2, 0]} receiveShadow raycast={NO_RAYCAST}>
        <planeGeometry args={[FLOOR_Z_V, slotLen]} />
        <meshStandardMaterial map={baseWallTex} roughness={0.9} />
      </mesh>
      <mesh position={[innerHalfW - 0.15, slotCenterY, -FLOOR_Z_V / 2]} rotation={[0, -Math.PI / 2, 0]} receiveShadow raycast={NO_RAYCAST}>
        <planeGeometry args={[FLOOR_Z_V, slotLen]} />
        <meshStandardMaterial map={baseWallTex} roughness={0.9} />
      </mesh>
      <mesh position={[0, backInnerY + backThick / 2, -FLOOR_Z_V / 2]} castShadow receiveShadow raycast={NO_RAYCAST}>
        <boxGeometry args={[innerW + wallThick * 2, backThick, FLOOR_Z_V]} />
        <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-1" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-2" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-3" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-4" color={rimColor} roughness={0.8} />
        <meshStandardMaterial attach="material-5" color={innerColor} roughness={0.9} />
      </mesh>
      <mesh position={[0, backInnerY, 0.25]} raycast={NO_RAYCAST}>
        <planeGeometry args={[innerW + 2, 1]} />
        <meshBasicMaterial color="#171716" transparent opacity={0.28} />
      </mesh>
      <mesh position={[-innerHalfW, fullCenterY, 0.25]} raycast={NO_RAYCAST}>
        <planeGeometry args={[1, fullLen]} />
        <meshBasicMaterial color="#171716" transparent opacity={0.28} />
      </mesh>
      <mesh position={[innerHalfW, fullCenterY, 0.25]} raycast={NO_RAYCAST}>
        <planeGeometry args={[1, fullLen]} />
        <meshBasicMaterial color="#171716" transparent opacity={0.28} />
      </mesh>
      <mesh position={[0, binBottomY - wallThick / 2, -FLOOR_Z_V / 2]} castShadow receiveShadow raycast={NO_RAYCAST}>
        <boxGeometry args={[innerW + wallThick * 2, wallThick, FLOOR_Z_V]} />
        <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-1" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-2" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-3" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-4" color={rimColor} roughness={0.8} />
        <meshStandardMaterial attach="material-5" color={innerColor} roughness={0.9} />
      </mesh>
      {count > 0 && (
        <group ref={(el) => { bookendRef.current = el; }} position={[0, restRearY - BOOKEND_THICK / 2, -H + BOOKEND_H_V / 2]}>
          <mesh castShadow receiveShadow raycast={NO_RAYCAST}>
            <boxGeometry args={[innerW - 4, BOOKEND_THICK, BOOKEND_H_V]} />
            <meshStandardMaterial attach="material-0" color="#363633" roughness={0.8} />
            <meshStandardMaterial attach="material-1" color="#363633" roughness={0.8} />
            <meshStandardMaterial attach="material-2" color="#2e2e2b" roughness={0.9} />
            <meshStandardMaterial attach="material-3" color="#3d3d3a" roughness={0.76} />
            <meshStandardMaterial attach="material-4" color="#454541" roughness={0.72} />
            <meshStandardMaterial attach="material-5" color="#2c2c29" roughness={0.88} />
          </mesh>
          <mesh position={[0, 0, BOOKEND_H_V / 2 + 0.12]} raycast={NO_RAYCAST}>
            <planeGeometry args={[innerW - 6, 1]} />
            <meshBasicMaterial color="#ffffff" transparent opacity={0.18} />
          </mesh>
          <mesh position={[0, 0, BOOKEND_H_V / 2 + 0.18]} raycast={NO_RAYCAST}>
            <planeGeometry args={[72, 4]} />
            <meshBasicMaterial color="#1f1f1d" />
          </mesh>
        </group>
      )}
    </group>
  );
}

/* ---------- collapses hover when pointer leaves the stack/cover bounds ---------- */
function HoverCatch(p: {
  count: number;
  isH: boolean;
  hoverIdx: number | null;
  ignorePointer: React.MutableRefObject<boolean>;
  extractRef: React.MutableRefObject<ExtractState | null>;
  onClear: () => void;
}) {
  const { size } = useThree();
  const push = H + GAP + THICK_V / 2 - STEP_V;
  const openExtra = p.hoverIdx !== null ? push : 0;
  const stackTopY = size.height / 2 - TOP_PAD + 15;
  const stackBottomY = size.height / 2 - TOP_PAD - Math.max(0, p.count - 1) * STEP_V - openExtra - 28;

  return (
    <mesh
      position={[0, 0, -300]}
      onPointerMove={(e) => {
        if (p.ignorePointer.current || p.extractRef.current || p.hoverIdx === null) return;
        if (p.isH) {
          p.onClear();
          return;
        }
        if (!e.ray.intersectPlane(Z_PLANE, TMP_PT)) return;
        const inX = Math.abs(TMP_PT.x) <= (W + HIT_CROSS_PAD) / 2;
        const inY = TMP_PT.y <= stackTopY && TMP_PT.y >= stackBottomY;
        if (!inX || !inY) p.onClear();
      }}
    >
      <planeGeometry args={[24000, 12000]} />
      <meshBasicMaterial transparent opacity={0} depthWrite={false} />
    </mesh>
  );
}

/* ---------- single 3D vinyl sleeve with procedural back-cover liner card ---------- */
function Sleeve3D(p: {
  i: number;
  item: QueueSleeve;
  isH: boolean;
  isNow: boolean;
  isHovered: boolean;
  isFlipped: boolean;
  ignorePointer: React.MutableRefObject<boolean>;
  extractRef: React.MutableRefObject<ExtractState | null>;
  liveFrac: number;
  durText: string;
  art: string | null;
  grooveTex: THREE.Texture;
  fmt: (s: number) => string;
  onGroupRef: (el: THREE.Group | null) => void;
  onFlipRef: (el: THREE.Group | null) => void;
  onHitRef: (el: THREE.Group | null) => void;
  onDiscRef: (el: THREE.Mesh | null) => void;
  getFlipGroup: () => THREE.Group | null;
  onHover: (i: number) => void;
  onToggleFlip: (id: string) => void;
  onClick: (trackIdx?: number) => void;
  onQueueSingle?: (track: QueueTrack, artKey: string) => void;
  onRemove: () => void;
}) {
  const { i, item, isH, isNow, isHovered, isFlipped, ignorePointer, extractRef, liveFrac, durText, art, grooveTex, fmt } = p;
  const { size } = useThree();
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [removeHovered, setRemoveHovered] = useState(false);
  const [hoveredRow, setHoveredRow] = useState<number | null>(null);

  useEffect(() => {
    if (!art) {
      setImg(null);
      return;
    }
    let dead = false;
    const el = new Image();
    if (!art.startsWith("blob:") && !art.startsWith("data:")) el.crossOrigin = "anonymous";
    el.onload = () => {
      if (!dead) setImg(el);
    };
    el.src = art;
    return () => {
      dead = true;
    };
  }, [art]);

  const spineCanvas = useMemo(() => document.createElement("canvas"), []);
  const coverCanvas = useMemo(() => document.createElement("canvas"), []);
  const backCanvas = useMemo(() => document.createElement("canvas"), []);
  const spineTex = useMemo(() => {
    const t = new THREE.CanvasTexture(spineCanvas);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    return t;
  }, [spineCanvas]);
  const coverTex = useMemo(() => {
    const t = new THREE.CanvasTexture(coverCanvas);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    return t;
  }, [coverCanvas]);
  const backTex = useMemo(() => {
    const t = new THREE.CanvasTexture(backCanvas);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    return t;
  }, [backCanvas]);

  useEffect(() => () => {
    spineTex.dispose();
    coverTex.dispose();
    backTex.dispose();
  }, [spineTex, coverTex, backTex]);

  useEffect(() => {
    if (isH) return;
    drawTopEdge(spineCanvas, { i, item, durText, isNow, isHovered });
    spineTex.needsUpdate = true;
  }, [spineCanvas, spineTex, isH, i, item, durText, isNow, isHovered]);

  useEffect(() => {
    drawCoverFace(coverCanvas, {
      i,
      item,
      durText,
      isNow,
      isHovered,
      isRemoveHovered: !isNow && removeHovered,
      flatMode: isH,
      img,
    });
    coverTex.needsUpdate = true;
  }, [coverCanvas, coverTex, i, item, durText, isNow, isHovered, removeHovered, isH, img]);

  useEffect(() => {
    drawBackFace(backCanvas, { item, isNow, fmt, hoveredRow });
    backTex.needsUpdate = true;
  }, [backCanvas, backTex, item, isNow, fmt, hoveredRow]);

  useEffect(() => {
    if (isNow && removeHovered) setRemoveHovered(false);
  }, [isNow, removeHovered]);

  const unitPx = isH ? size.height / H_WORLD_H : 1;
  const worldW = isH ? size.width / unitPx : size.width;
  const basePos = isH ? -worldW / 2 + LEFT_PAD_H + i * STEP_H_FLAT : size.height / 2 - TOP_PAD - i * STEP_V;

  // Map a raycast hit on the flipped back face (material-5) into 256x256 top-down canvas coords
  const toBackCanvasCoords = (e: ThreeEvent<MouseEvent | PointerEvent>) => {
    const fg = p.getFlipGroup();
    if (!fg) return null;
    const local = fg.worldToLocal(e.point.clone());
    // In flipGroup local space on the -Z face, x is inverted relative to viewer when rotated 180 deg around Y
    const cx = W / 2 - local.x;
    const cy = H / 2 - local.y;
    return { cx, cy };
  };

  const toFrontCanvasCoords = (e: ThreeEvent<MouseEvent | PointerEvent>) => {
    const fg = p.getFlipGroup();
    if (!fg) return null;
    const local = fg.worldToLocal(e.point.clone());
    return { cx: local.x + W / 2, cy: H / 2 - local.y };
  };

  const handleOver = (e: ThreeEvent<PointerEvent>) => {
    e.stopPropagation();
    if (!ignorePointer.current && !extractRef.current) p.onHover(i);
  };

  const handleMove = (e: ThreeEvent<PointerEvent>) => {
    e.stopPropagation();
    if (!ignorePointer.current && !extractRef.current) p.onHover(i);

    if (isFlipped) {
      const pt = toBackCanvasCoords(e);
      if (!pt) return;
      if (pt.cy >= BACK_HEAD_Y && pt.cy < BACK_HEAD_Y + BACK_ROW_H * BACK_MAX_ROWS) {
        const r = Math.floor((pt.cy - BACK_HEAD_Y) / BACK_ROW_H);
        setHoveredRow(r >= 0 && r < item.tracks.length ? r : null);
      } else {
        setHoveredRow(null);
      }
      return;
    }

    if (isH && !isNow) {
      const pt = toFrontCanvasCoords(e);
      if (!pt) return;
      const over = pt.cx >= W - 36 && pt.cx <= W && pt.cy >= 4 && pt.cy <= 36;
      setRemoveHovered((prev) => (prev === over ? prev : over));
    }
  };

  const handleOut = () => {
    setRemoveHovered(false);
    setHoveredRow(null);
  };

  const handleContextMenu = (e: ThreeEvent<MouseEvent>) => {
    e.stopPropagation();
    e.nativeEvent.preventDefault();
    if (item.tracks.length > 1) p.onToggleFlip(item.id);
  };

  const handleSlotClick = (e: ThreeEvent<MouseEvent>) => {
    e.stopPropagation();
    if (!isNow && !isHovered && e.point.x > W / 2 - 22) {
      p.onRemove();
      return;
    }
    p.onClick();
  };

  const handleJacketClick = (e: ThreeEvent<MouseEvent>) => {
    e.stopPropagation();
    if (isFlipped) {
      const pt = toBackCanvasCoords(e);
      if (!pt) return;
      // Top-right FRONT flip-back button
      if (pt.cy <= 38 && pt.cx >= W - 50) {
        p.onToggleFlip(item.id);
        return;
      }
      if (pt.cy >= BACK_HEAD_Y && pt.cy < BACK_HEAD_Y + BACK_ROW_H * BACK_MAX_ROWS) {
        const r = Math.floor((pt.cy - BACK_HEAD_Y) / BACK_ROW_H);
        if (r >= 0 && r < item.tracks.length) {
          // Right edge '+' queues the individual track as a standalone CUT single
          if (pt.cx >= W - 28 && p.onQueueSingle) {
            p.onQueueSingle(item.tracks[r], item.artKey);
            return;
          }
          p.onClick(r);
          return;
        }
      }
      p.onToggleFlip(item.id);
      return;
    }

    const pt = toFrontCanvasCoords(e);
    if (pt) {
      const canFlip = item.tracks.length > 1;
      if (isH && !isNow && pt.cx >= W - 36 && pt.cy >= 4 && pt.cy <= 36) {
        p.onRemove();
        return;
      }
      if (canFlip && isHovered) {
        const fx = !isNow && isH ? W - 64 : W - 36;
        if (pt.cx >= fx && pt.cx <= fx + 30 && pt.cy >= 4 && pt.cy <= 34) {
          p.onToggleFlip(item.id);
          return;
        }
      }
    }

    if (!isH && !isNow && e.face?.materialIndex === 2 && e.point.x > W / 2 - 22) {
      p.onRemove();
      return;
    }
    p.onClick();
  };

  const sideColor = isNow ? "#cf4018" : "#bdbcb6";

  if (isH) {
    const barMaxW = W - 4;
    const barW = Math.max(0.01, barMaxW * liveFrac);

    return (
      <group
        ref={p.onGroupRef}
        position={[basePos, 0, FLAT_REST_Z]}
        onPointerOver={handleOver}
        onPointerMove={handleMove}
        onPointerOut={handleOut}
        onClick={handleJacketClick}
        onContextMenu={handleContextMenu}
      >
        <group ref={p.onFlipRef} position={[W / 2, 0, 0]}>
          <mesh ref={p.onDiscRef} position={[-2, 0, -1.5]} rotation={[Math.PI / 2, 0, 0]} castShadow receiveShadow>
            <cylinderGeometry args={[DISC_R, DISC_R, 1.6, 64]} />
            <meshStandardMaterial map={grooveTex} roughness={0.45} />
          </mesh>
          <mesh castShadow receiveShadow>
            <boxGeometry args={[W, H, THICK_H]} />
            <meshStandardMaterial attach="material-0" color={sideColor} roughness={0.9} />
            <meshStandardMaterial attach="material-1" color={sideColor} roughness={0.9} />
            <meshStandardMaterial attach="material-2" color={sideColor} roughness={0.9} />
            <meshStandardMaterial attach="material-3" color={sideColor} roughness={0.9} />
            <meshStandardMaterial attach="material-4" map={coverTex} roughness={0.82} />
            <meshStandardMaterial attach="material-5" map={backTex} roughness={0.88} />
          </mesh>
          {isNow && (
            <group position={[0, -H / 2 + 2.5, THICK_H / 2 + 0.25]}>
              <mesh raycast={NO_RAYCAST}>
                <planeGeometry args={[barMaxW, 4]} />
                <meshBasicMaterial color="#171716" transparent opacity={0.35} />
              </mesh>
              <mesh position={[-barMaxW / 2 + barW / 2, 0, 0.1]} raycast={NO_RAYCAST}>
                <planeGeometry args={[barW, 4]} />
                <meshBasicMaterial color="#ff4f1f" />
              </mesh>
            </group>
          )}
        </group>
      </group>
    );
  }

  // vertical mode
  const hitTop = i === 0 ? 15 : 7;
  const hitH = hitTop + 17;
  const hitCenterY = (hitTop - 17) / 2;
  const progSpan = Math.max(0.01, W * liveFrac);

  return (
    <>
      <group ref={p.onHitRef} position={[0, basePos, 1]}>
        <mesh position={[0, hitCenterY, 0]} onPointerOver={handleOver} onClick={handleSlotClick}>
          <planeGeometry args={[W + HIT_CROSS_PAD, hitH]} />
          <meshBasicMaterial transparent opacity={0} depthWrite={false} />
        </mesh>
      </group>

      <group
        ref={p.onGroupRef}
        position={[0, basePos, 0]}
        rotation={[Math.PI / 2, 0, 0]}
        onPointerOver={handleOver}
        onPointerMove={handleMove}
        onPointerOut={handleOut}
        onClick={handleJacketClick}
        onContextMenu={handleContextMenu}
      >
        <group ref={p.onFlipRef} position={[0, -H / 2, 0]}>
          <mesh ref={p.onDiscRef} position={[0, -2, -4.75]} rotation={[Math.PI / 2, 0, 0]} castShadow receiveShadow>
            <cylinderGeometry args={[DISC_R, DISC_R, 1.6, 64]} />
            <meshStandardMaterial map={grooveTex} roughness={0.45} />
          </mesh>
          <mesh castShadow receiveShadow>
            <boxGeometry args={[W, H, THICK_V]} />
            <meshStandardMaterial attach="material-0" color={sideColor} roughness={0.9} />
            <meshStandardMaterial attach="material-1" color={sideColor} roughness={0.9} />
            <meshStandardMaterial attach="material-2" map={spineTex} roughness={0.85} />
            <meshStandardMaterial attach="material-3" color={sideColor} roughness={0.9} />
            <meshStandardMaterial attach="material-4" map={coverTex} roughness={0.82} />
            <meshStandardMaterial attach="material-5" map={backTex} roughness={0.88} />
          </mesh>
          {isNow && (
            <group position={[0, H / 2 + 0.3, THICK_V / 2 - 1.5]} rotation={[-Math.PI / 2, 0, 0]}>
              <mesh>
                <planeGeometry args={[W, 2]} />
                <meshBasicMaterial color="#171716" transparent opacity={0.2} />
              </mesh>
              <mesh position={[-W / 2 + progSpan / 2, 0, 0.2]}>
                <planeGeometry args={[progSpan, 2]} />
                <meshBasicMaterial color="#171716" />
              </mesh>
            </group>
          )}
        </group>
      </group>
    </>
  );
}

/* ---------- synchronized animation controller ---------- */
function CrateScene(p: {
  items: QueueSleeve[];
  idx: number;
  isH: boolean;
  hoverIdx: number | null;
  flippedId: string | null;
  activeOnPlatterId: string | null;
  flyingId: string | null;
  hiddenSleeveIds?: string[];
  pendingDrop?: PendingDrop | null;
  scrollRef: React.MutableRefObject<number>;
  arts: Record<string, string>;
  liveFrac: number;
  ignorePointer: React.MutableRefObject<boolean>;
  extractRef: React.MutableRefObject<ExtractState | null>;
  grooveTex: THREE.Texture;
  fmt: (s: number) => string;
  onHover: (i: number) => void;
  onClearHover: () => void;
  onToggleFlip: (id: string) => void;
  onRequestSelect: (i: number, trackIdx?: number) => void;
  onQueueSingle?: (track: QueueTrack, artKey: string) => void;
  onLaunch?: (i: number, origin: DiscLaunch) => void;
  onDropTargets?: (seq: number, targets: DropTarget[]) => void;
  onRemove: (i: number) => void;
}) {
  const { items, isH, hoverIdx, flippedId, activeOnPlatterId, flyingId, hiddenSleeveIds, pendingDrop, scrollRef, extractRef } = p;
  const { size, camera, gl } = useThree();
  const groupRefs = useRef<(THREE.Group | null)[]>([]);
  const flipRefs = useRef<(THREE.Group | null)[]>([]);
  const hitGroupRefs = useRef<(THREE.Group | null)[]>([]);
  const discRefs = useRef<(THREE.Mesh | null)[]>([]);
  const bookendRef = useRef<THREE.Group | null>(null);
  const animMap = useRef<SleeveAnimMap>(new Map());
  const prevHiddenRef = useRef<IdSet>(new Set());
  const handledDropSeqRef = useRef(0);
  const onLaunchRef = useRef(p.onLaunch);
  const onDropTargetsRef = useRef(p.onDropTargets);
  const onClearHoverRef = useRef(p.onClearHover);
  onLaunchRef.current = p.onLaunch;
  onDropTargetsRef.current = p.onDropTargets;
  onClearHoverRef.current = p.onClearHover;

  const hiddenSet = useMemo(() => new Set(hiddenSleeveIds ?? []), [hiddenSleeveIds]);

  useEffect(() => {
    if (!isH || !pendingDrop || !pendingDrop.ids.length) return;
    if (handledDropSeqRef.current === pendingDrop.seq) return;
    handledDropSeqRef.current = pendingDrop.seq;

    onClearHoverRef.current();

    const unitPx = size.height / H_WORLD_H;
    const worldW = size.width / unitPx;
    const dist = horizontalDist(worldW, H_WORLD_H);
    const faceZ = FLAT_REST_Z + THICK_H / 2;
    const zScale = dist / (dist - faceZ);
    const leftOriginX = -worldW / 2 + LEFT_PAD_H;

    const idxs = pendingDrop.ids
      .map((id) => items.findIndex((t) => t.id === id))
      .filter((k) => k >= 0);

    if (!idxs.length) {
      onDropTargetsRef.current?.(pendingDrop.seq, []);
      return;
    }

    const firstI = idxs[0];
    const lastI = idxs[Math.min(idxs.length, MAX_FLY_FRAME) - 1];
    const maxScroll = Math.max(0, horizontalContentSpan(items.length) - worldW);

    const slotMin = Math.max(0, LEFT_PAD_H + firstI * STEP_H_FLAT - 18);
    const slotMax = LEFT_PAD_H + lastI * STEP_H_FLAT + W + BOOKEND_GAP + BOOKEND_THICK + 32;
    let nextScroll = scrollRef.current;
    if (slotMin < nextScroll) nextScroll = slotMin;
    else if (slotMax > nextScroll + worldW) nextScroll = slotMax - worldW;
    nextScroll = Math.max(0, Math.min(maxScroll, nextScroll));
    scrollRef.current = nextScroll;

    const rect = gl.domElement.getBoundingClientRect();
    const targets: DropTarget[] = pendingDrop.ids.slice(0, MAX_FLY_FRAME).map((trackId) => {
      const i = items.findIndex((t) => t.id === trackId);
      const wx = leftOriginX + Math.max(0, i) * STEP_H_FLAT + W / 2;
      const sx = rect.left + rect.width / 2 + (wx - nextScroll) * unitPx * zScale;
      const sy = rect.top + rect.height / 2;
      return {
        trackId,
        x: sx,
        y: sy,
        size: H * unitPx * zScale,
      };
    });

    onDropTargetsRef.current?.(pendingDrop.seq, targets);
  }, [isH, pendingDrop, items, size.width, size.height, gl, scrollRef]);

  useFrame((_, dtRaw) => {
    const dt = Math.min(dtRaw, 0.05);
    const k = Math.min(1, dt * 13);
    const unitPx = isH ? size.height / H_WORLD_H : 1;
    const worldW = isH ? size.width / unitPx : size.width;
    const count = items.length;
    const map = animMap.current;
    const prevHidden = prevHiddenRef.current;

    if (map.size > count + 8) {
      const liveIds = new Set(items.map((t) => t.id));
      for (const id of map.keys()) {
        if (!liveIds.has(id)) map.delete(id);
      }
    }

    if (isH) {
      const leftOriginX = -worldW / 2 + LEFT_PAD_H;

      for (let i = 0; i < count; i++) {
        const t = items[i];
        const baseX = leftOriginX + i * STEP_H_FLAT;
        let s = map.get(t.id);
        if (!s) {
          s = { pos: baseX, rotX: 0, rotY: 0, tz: FLAT_REST_Z, discPeek: 0 };
          map.set(t.id, s);
        }

        if (prevHidden.has(t.id) && !hiddenSet.has(t.id)) s.tz = FLAT_REST_Z + 20;

        const isFlip = flippedId === t.id;
        s.pos += (baseX - s.pos) * k;
        const targetZ = isFlip ? FLAT_HOVER_Z + 12 : hoverIdx === i ? FLAT_HOVER_Z : FLAT_REST_Z;
        s.tz += (targetZ - s.tz) * k;
        s.rotY += ((isFlip ? Math.PI : 0) - s.rotY) * k;

        const clearOfNeighbors = s.tz > FLAT_REST_Z + 12 && !isFlip;
        const targetPeek = hoverIdx === i && clearOfNeighbors ? FLAT_DISC_PEEK : 0;
        const peekRate = Math.min(1, dt * (hoverIdx === i ? 12 : 20));
        s.discPeek += (targetPeek - s.discPeek) * peekRate;

        const isSleeveHidden = hiddenSet.has(t.id);
        const grp = groupRefs.current[i];
        if (grp) {
          grp.visible = !isSleeveHidden;
          grp.position.set(s.pos, 0, s.tz);
        }
        const fg = flipRefs.current[i];
        if (fg) fg.rotation.y = s.rotY;
        const dm = discRefs.current[i];
        if (dm) {
          dm.visible = !isSleeveHidden && !isFlip;
          dm.position.x = -2 + s.discPeek;
        }
      }

      prevHiddenRef.current = hiddenSet;

      if (bookendRef.current && count > 0) {
        const last = map.get(items[count - 1].id)!;
        const discRight = last.pos + W / 2 - 2 + last.discPeek + DISC_R;
        const targetRearX = Math.max(last.pos + W + BOOKEND_GAP, discRight + 6);
        bookendRef.current.position.x += (targetRearX + BOOKEND_THICK / 2 - bookendRef.current.position.x) * k;
      }
      return;
    }

    // vertical mode
    const origin = size.height / 2 - TOP_PAD;
    const ex = extractRef.current;
    const exIdx = ex ? items.findIndex((t) => t.id === ex.id) : -1;
    if (ex && exIdx === -1) extractRef.current = null;

    for (let i = 0; i < count; i++) {
      const t = items[i];
      let s = map.get(t.id);
      if (!s) {
        s = { pos: origin - i * STEP_V, rotX: Math.PI / 2, rotY: 0, tz: 0, discPeek: -2 };
        map.set(t.id, s);
      }

      const isFlip = flippedId === t.id;
      const isActiveTarget = (ex && exIdx === i) || hoverIdx === i || isFlip;
      const rate = ex && exIdx === i ? Math.min(1, dt * 20) : k;
      const targetRx = isActiveTarget ? 0 : Math.PI / 2;
      const targetTz = isFlip ? 18 : isActiveTarget ? 2 : 0;
      s.rotX = Math.max(0, Math.min(Math.PI / 2, s.rotX + (targetRx - s.rotX) * rate));
      s.rotY += ((isFlip && s.rotX < 0.25 ? Math.PI : 0) - s.rotY) * k;
      s.tz += (targetTz - s.tz) * rate;
    }

    prevHiddenRef.current = hiddenSet;

    let prevPos = 0;
    let prevRot = Math.PI / 2;

    for (let i = 0; i < count; i++) {
      const t = items[i];
      const s = map.get(t.id)!;
      const basePos = origin - i * STEP_V;
      let nextPos = basePos;

      if (i > 0) {
        const minSep = Math.max(STEP_V, frontExtentV(prevRot) + backExtentV(s.rotX) + GAP);
        nextPos = Math.min(basePos, prevPos - minSep);
      }
      s.pos = nextPos;

      const isExtractingThis = ex && exIdx === i;
      const isFlip = flippedId === t.id;
      const isDiscHidden = t.id === flyingId || t.id === activeOnPlatterId || isFlip;
      const isSleeveHidden = hiddenSet.has(t.id);
      const targetPeek = isExtractingThis ? 15 : hoverIdx === i && !isFlip ? 15 : -2;
      let safePeek = targetPeek;
      if (i > 0) {
        const gapFromPrev = prevPos - frontExtentV(prevRot) - s.pos;
        const maxPeek = gapFromPrev - 2;
        if (safePeek > maxPeek) safePeek = Math.max(-2, maxPeek);
      }
      const peekRate = isExtractingThis ? Math.min(1, dt * 20) : k;
      s.discPeek += (safePeek - s.discPeek) * peekRate;

      const grp = groupRefs.current[i];
      if (grp) {
        grp.visible = !isSleeveHidden;
        grp.position.set(0, s.pos, s.tz);
        grp.rotation.set(s.rotX, 0, 0);
      }
      const fg = flipRefs.current[i];
      if (fg) fg.rotation.y = s.rotY;
      const hit = hitGroupRefs.current[i];
      if (hit) hit.position.y = s.pos;
      const dm = discRefs.current[i];
      if (dm) {
        dm.visible = !isDiscHidden;
        dm.position.y = H / 2 - DISC_R + s.discPeek;
      }

      prevPos = nextPos;
      prevRot = s.rotX;
    }

    if (bookendRef.current && count > 0) {
      const last = map.get(items[count - 1].id)!;
      const openFrac = Math.cos(last.rotX);
      const bGap = BOOKEND_GAP + (GAP - BOOKEND_GAP) * openFrac;
      const rearY = last.pos - frontExtentV(last.rotX) - bGap;
      bookendRef.current.position.y = rearY - BOOKEND_THICK / 2;
    }

    if (ex && !ex.fired && exIdx >= 0) {
      ex.elapsed += dt;
      const t = items[exIdx];
      const s = map.get(t.id)!;
      const grp = groupRefs.current[exIdx];
      const dm = discRefs.current[exIdx];

      if (grp && dm && (s.rotX < 0.14 || ex.elapsed >= 0.22)) {
        ex.fired = true;
        grp.updateWorldMatrix(true, true);
        camera.updateMatrixWorld();

        grp.getWorldPosition(TMP_SLOT).project(camera);
        dm.getWorldPosition(TMP_DISC).project(camera);
        TMP_EDGE.set(DISC_R, 0, 0).applyMatrix4(dm.matrixWorld).project(camera);

        const rect = gl.domElement.getBoundingClientRect();
        const slotTopY = rect.top + (-TMP_SLOT.y * 0.5 + 0.5) * rect.height;
        const cx = rect.left + (TMP_DISC.x * 0.5 + 0.5) * rect.width;
        const cy = rect.top + (-TMP_DISC.y * 0.5 + 0.5) * rect.height;
        const edgeX = rect.left + (TMP_EDGE.x * 0.5 + 0.5) * rect.width;
        const sizePx = Math.max(40, Math.abs(edgeX - cx) * 2);

        dm.visible = false;
        extractRef.current = null;
        onLaunchRef.current?.(exIdx, {
          trackId: t.id,
          x: cx,
          y: cy,
          size: sizePx,
          slotTopY,
        });
      }
    }
  });

  return (
    <>
      <BinCrate count={items.length} isH={isH} bookendRef={bookendRef} />
      {items.map((item, i) => (
        <Sleeve3D
          key={item.id}
          i={i}
          item={item}
          isH={isH}
          isNow={i === p.idx}
          isHovered={hoverIdx === i}
          isFlipped={flippedId === item.id}
          ignorePointer={p.ignorePointer}
          extractRef={extractRef}
          liveFrac={p.liveFrac}
          durText={item.duration ? p.fmt(item.duration) : "--:--"}
          art={p.arts[item.artKey] ?? null}
          grooveTex={p.grooveTex}
          fmt={p.fmt}
          onGroupRef={(el) => { groupRefs.current[i] = el; }}
          onFlipRef={(el) => { flipRefs.current[i] = el; }}
          onHitRef={(el) => { hitGroupRefs.current[i] = el; }}
          onDiscRef={(el) => { discRefs.current[i] = el; }}
          getFlipGroup={() => flipRefs.current[i] ?? null}
          onHover={p.onHover}
          onToggleFlip={p.onToggleFlip}
          onClick={(trackIdx) => p.onRequestSelect(i, trackIdx)}
          onQueueSingle={p.onQueueSingle}
          onRemove={() => p.onRemove(i)}
        />
      ))}
    </>
  );
}

/* ---------- main queue staging bay ---------- */
export default function QueueBin(p: Props) {
  const {
    open,
    items,
    idx,
    arts,
    repeat,
    liveFrac,
    orientation = "vertical",
    variant = "tray",
    title = orientation === "horizontal" ? "Queue Rail" : "Queue",
    emptyText = orientation === "horizontal"
      ? "Rail empty — queue an album above to stage discs."
      : "Nothing queued.",
    fmt,
  } = p;

  const isH = orientation === "horizontal";

  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [flippedId, setFlippedId] = useState<string | null>(null);
  const wellRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef(0);
  const lenRef = useRef(items.length);
  const ignorePointer = useRef(false);
  const extractRef = useRef<ExtractState | null>(null);
  const lastMouse = useRef<{ x: number; y: number } | null>(null);
  const wheelAccum = useRef(0);
  const grooveTex = useMemo(makeGrooveTex, []);

  lenRef.current = items.length;
  const safeHover = hoverIdx !== null && hoverIdx < items.length ? hoverIdx : null;

  useEffect(() => () => grooveTex.dispose(), [grooveTex]);

  useEffect(() => {
    if (flippedId && !items.some((x) => x.id === flippedId)) setFlippedId(null);
  }, [items, flippedId]);

  useEffect(() => {
    const el = wellRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!lenRef.current || extractRef.current) return;
      if (isH) {
        const unitPx = Math.max(0.2, el.clientHeight / H_WORLD_H);
        const worldW = el.clientWidth / unitPx;
        const maxScroll = Math.max(0, horizontalContentSpan(lenRef.current) - worldW);
        if (maxScroll <= 0) return;
        e.preventDefault();
        const raw = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        const delta = e.deltaMode === 1 ? raw * 32 : e.deltaMode === 2 ? raw * 240 : raw;
        scrollRef.current = Math.max(0, Math.min(maxScroll, scrollRef.current + delta / unitPx));
        return;
      }

      e.preventDefault();
      ignorePointer.current = true;
      const raw = e.deltaY;
      const delta = e.deltaMode === 1 ? raw * 32 : e.deltaMode === 2 ? raw * 240 : raw;
      wheelAccum.current += delta;
      if (Math.abs(wheelAccum.current) < WHEEL_STEP) return;
      const dir = wheelAccum.current > 0 ? 1 : -1;
      wheelAccum.current = 0;
      setHoverIdx((cur) => {
        const len = lenRef.current;
        if (cur === null || cur >= len) return dir > 0 ? 0 : len - 1;
        return Math.max(0, Math.min(len - 1, cur + dir));
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [isH]);

  // Press F while hovering a multi-track sleeve to flip it to the liner card tracklist
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === "INPUT") return;
      if (e.key.toLowerCase() !== "f" || !open || safeHover === null) return;
      const it = items[safeHover];
      if (it && it.tracks.length > 1) {
        setFlippedId((cur) => (cur === it.id ? null : it.id));
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [open, safeHover, items]);

  useEffect(() => {
    const el = wellRef.current;
    if (!el) return;

    if (isH) {
      const unitPx = Math.max(0.2, el.clientHeight / H_WORLD_H);
      const worldW = el.clientWidth / unitPx;
      const maxScroll = Math.max(0, horizontalContentSpan(items.length) - worldW);
      if (scrollRef.current > maxScroll) scrollRef.current = maxScroll;
      return;
    }

    const viewSpan = el.clientHeight;
    if (safeHover === null) {
      const contentSpan = TOP_PAD + Math.max(0, items.length - 1) * STEP_V + THICK_V / 2 + BOOKEND_GAP + BOOKEND_THICK + 40;
      const maxScroll = Math.max(0, contentSpan - viewSpan);
      if (scrollRef.current > maxScroll) scrollRef.current = maxScroll;
      return;
    }

    const contentSpan = TOP_PAD + Math.max(0, items.length - 1) * STEP_V + H + GAP + BOOKEND_THICK + 28;
    const maxScroll = Math.max(0, contentSpan - viewSpan);
    const slotStart = safeHover === 0 ? 0 : Math.max(0, TOP_PAD + safeHover * STEP_V - 22);
    const slotEnd = TOP_PAD + safeHover * STEP_V + H + GAP + BOOKEND_THICK + 20;
    let next = scrollRef.current;
    if (slotStart < next) next = slotStart;
    else if (slotEnd > next + viewSpan) next = slotEnd - viewSpan;
    scrollRef.current = Math.max(0, Math.min(maxScroll, next));
  }, [safeHover, items.length, isH]);

  const handleWellPointerMove = (e: React.PointerEvent) => {
    if (isH) return;
    const prev = lastMouse.current;
    if (!prev) {
      lastMouse.current = { x: e.clientX, y: e.clientY };
      return;
    }
    if (Math.hypot(e.clientX - prev.x, e.clientY - prev.y) > 4) {
      ignorePointer.current = false;
      lastMouse.current = { x: e.clientX, y: e.clientY };
    }
  };

  const handleToggleFlip = (id: string) => {
    setFlippedId((cur) => (cur === id ? null : id));
  };

  const handleRequestSelect = (i: number, trackIdx?: number) => {
    const it = items[i];
    if (!it) return;
    setFlippedId(null);
    if (isH || i === idx || !p.onLaunch || !open || prefersReducedMotion()) {
      p.onJump(i, trackIdx);
      return;
    }
    setHoverIdx(i);
    extractRef.current = { id: it.id, elapsed: 0, fired: false };
    p.onExtractStart?.(i, trackIdx);
  };

  const totalSecs = items.reduce((sum, it) => sum + (it.duration || 0), 0);
  const showCanvas = isH || items.length > 0;
  const hostClass = variant === "embedded" ? "hq-bin-host" : "tray" + (open ? " open" : "");

  return (
    <aside className={hostClass}>
      <div className="tray-head">
        <div className="tray-meta">
          <h2>{title}</h2>
          <span>{items.length} · {fmt(totalSecs)}</span>
        </div>
        <div className="tray-ctrl">
          <button className="qbtn" onClick={p.onShuffle} title="Shuffle upcoming">SHF</button>
          <button
            className={"qbtn" + (repeat !== "off" ? (repeat === "one" ? " on-accent" : " on") : "")}
            onClick={p.onCycleRepeat}
            title={`Repeat: ${repeat}`}
          >
            {repeat === "one" ? "RPT 1" : repeat === "all" ? "RPT A" : "RPT"}
          </button>
          <button className="qbtn" onClick={p.onClear} title="Clear upcoming">CLR</button>
        </div>
      </div>

      <div
        ref={wellRef}
        className={"bin-well" + (safeHover !== null ? " hovering" : "")}
        onPointerMove={handleWellPointerMove}
        onMouseLeave={() => {
          ignorePointer.current = false;
          lastMouse.current = null;
          wheelAccum.current = 0;
          if (!extractRef.current && !flippedId) setHoverIdx(null);
        }}
      >
        {showCanvas && (
          <Canvas
            flat
            shadows
            dpr={[1, 2]}
            frameloop={open ? "always" : "demand"}
            camera={{ fov: isH ? 3 : FOV, near: 10, far: 12000 }}
            onPointerMissed={() => {
              if (!extractRef.current) {
                setHoverIdx(null);
                setFlippedId(null);
              }
            }}
          >
            <color attach="background" args={["#cac9c3"]} />
            <CameraRig scrollRef={scrollRef} isH={isH} />
            <HoverCatch
              count={items.length}
              isH={isH}
              hoverIdx={safeHover}
              ignorePointer={ignorePointer}
              extractRef={extractRef}
              onClear={() => setHoverIdx(null)}
            />
            <ambientLight intensity={1.45} />
            <CrateScene
              items={items}
              idx={idx}
              isH={isH}
              hoverIdx={safeHover}
              flippedId={flippedId}
              activeOnPlatterId={p.activeOnPlatterId ?? null}
              flyingId={p.flyingId ?? null}
              hiddenSleeveIds={p.hiddenSleeveIds}
              pendingDrop={p.pendingDrop}
              scrollRef={scrollRef}
              arts={arts}
              liveFrac={liveFrac}
              ignorePointer={ignorePointer}
              extractRef={extractRef}
              grooveTex={grooveTex}
              fmt={fmt}
              onHover={setHoverIdx}
              onClearHover={() => setHoverIdx(null)}
              onToggleFlip={handleToggleFlip}
              onRequestSelect={handleRequestSelect}
              onQueueSingle={p.onQueueSingle}
              onLaunch={p.onLaunch}
              onDropTargets={p.onDropTargets}
              onRemove={(i) => {
                if (extractRef.current?.id === items[i]?.id) extractRef.current = null;
                if (flippedId === items[i]?.id) setFlippedId(null);
                p.onRemove(i);
                if (safeHover === i) setHoverIdx(null);
              }}
            />
          </Canvas>
        )}

        {items.length === 0 && (
          <p className={isH ? "hq-empty-overlay" : "empty"}>{emptyText}</p>
        )}
      </div>
    </aside>
  );
}
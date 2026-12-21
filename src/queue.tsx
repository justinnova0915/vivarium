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
  pos: number;      // y (vertical) or x (horizontal)
  rot: number;      // rx (vertical); 0 (flat face-up in horizontal mode)
  tz: number;
  discPeek: number;
};

type SleeveAnimMap = Map<string, SleeveAnim>;
type ExtractState = { id: string; elapsed: number; fired: boolean };
type IdSet = Set<string>;

type Props = {
  open: boolean;
  queue: QueueTrack[];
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
  info: (t: QueueTrack) => { title: string; artist: string };
  fmt: (s: number) => string;
  onJump: (i: number) => void;
  onExtractStart?: (i: number) => void;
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
const THICK_V = 14;                               // vertical mode slim spine thickness
const THICK_H = 12;                               // horizontal face-up jacket thickness
const STEP_V = 24;                                // vertical mode upright spine spacing
const GAP_H = 20;                                 // gap between face-up square covers
const STEP_H_FLAT = W + GAP_H;                    // 276 world units per horizontal slot
const GAP = 8;                                    // vertical mode breathing room under expanded cover
const TOP_PAD = 28;
const LEFT_PAD_H = 24;
const H_WORLD_H = H + 32;                         // 288 world units tall
const FOV = 28;
const DEG = Math.PI / 180;
const H_MAX_HALF_ANGLE = 8 * DEG;                 // keeps horizontal tray perspective subtle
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
const FLAT_BIN_DEPTH = 48;                        // recessed tray depth from z=0 rim to floor
const FLAT_REST_Z = -FLAT_BIN_DEPTH + RAIL_H + THICK_H / 2; // -39 (bottom sits flush on rails at -45)
const FLAT_HOVER_Z = -18;                         // lifts clear of neighbors (-33) with crisp drop shadow
const FLAT_BOOKEND_H = 38;                        // rises cleanly above flat sleeves, recessed 7 units under rim
const FLAT_DISC_PEEK = 46;                        // vinyl disc slides out right edge on hover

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

/* ---------- shared grooved vinyl texture ---------- */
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

/* ---------- repeating slot texture for the recessed bin floor ---------- */
function makeFloorTex(isH: boolean) {
  const c = document.createElement("canvas");
  if (isH) {
    c.width = 512;
    c.height = 256;
    const g = c.getContext("2d")!;
    g.fillStyle = "#b4b3ad";
    g.fillRect(0, 0, c.width, c.height);

    // crisp slot divider line aligned dead-center in every gap between face-up covers
    g.fillStyle = "rgba(23,23,22,0.18)";
    g.fillRect(0, 0, 2, c.height);
    g.fillStyle = "rgba(255,255,255,0.22)";
    g.fillRect(2, 0, 1.5, c.height);

    // subtle edge index ticks next to top and bottom walls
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

/* ---------- repeating slot grooves for inner bin walls ---------- */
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

function drawCroppedArt(
  g: CanvasRenderingContext2D,
  img: HTMLImageElement | null,
  fallbackTitle: string
) {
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
  p: { i: number; title: string; durText: string; isNow: boolean; isHovered: boolean }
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
  g.fillText(p.durText, rightEdge, ty);

  if (!p.isNow) {
    g.fillStyle = p.isHovered ? "rgba(23,23,22,0.85)" : "rgba(23,23,22,0.52)";
    g.font = "400 11px 'Helvetica Neue', Helvetica, Arial, sans-serif";
    g.textAlign = "center";
    g.fillText("×", W - 11, ty - 0.4);
  }

  g.fillStyle = "#171716";
  g.font = "600 9px 'Helvetica Neue', Helvetica, Arial, sans-serif";
  g.textAlign = "left";
  g.fillText(trimText(g, p.title, rightEdge - 64), 24, ty);
}

/* ---------- vertical mode: square cover art texture (revealed on hover) ---------- */
function drawCoverFace(
  c: HTMLCanvasElement,
  p: { title: string; artist: string; isNow: boolean; img: HTMLImageElement | null }
) {
  const S = 2;
  if (c.width !== W * S || c.height !== H * S) {
    c.width = W * S;
    c.height = H * S;
  }
  const g = c.getContext("2d")!;
  g.setTransform(S, 0, 0, S, 0, 0);

  drawCroppedArt(g, p.img, p.title);

  const grad = g.createLinearGradient(0, H - 64, 0, H);
  grad.addColorStop(0, "rgba(23,23,22,0)");
  grad.addColorStop(1, "rgba(23,23,22,0.86)");
  g.fillStyle = grad;
  g.fillRect(0, H - 64, W, 64);

  g.fillStyle = "#f4f3ef";
  g.textAlign = "left";
  g.textBaseline = "alphabetic";
  g.font = "600 12px 'Helvetica Neue', Helvetica, Arial, sans-serif";
  g.fillText(trimText(g, p.title, W - 20), 10, H - 22);

  g.fillStyle = "rgba(244,243,239,0.82)";
  g.font = "400 11px 'Helvetica Neue', Helvetica, Arial, sans-serif";
  g.fillText(trimText(g, p.artist || "Unknown artist", W - 20), 10, H - 9);

  g.strokeStyle = p.isNow ? "#ff4f1f" : "rgba(23,23,22,0.28)";
  g.lineWidth = 2;
  g.strokeRect(1, 1, W - 2, H - 2);
}

/* ---------- horizontal mode: always-readable face-up cover texture ---------- */
function drawFlatCoverFace(
  c: HTMLCanvasElement,
  p: {
    i: number;
    title: string;
    artist: string;
    durText: string;
    isNow: boolean;
    isHovered: boolean;
    isRemoveHovered: boolean;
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

  drawCroppedArt(g, p.img, p.title);

  // subtle hollow jacket opening crease along the right edge
  g.fillStyle = "rgba(23,23,22,0.42)";
  g.fillRect(W - 2.5, 4, 2.5, H - 8);

  // crisp bottom scrim for high-contrast track readability
  const grad = g.createLinearGradient(0, H - 84, 0, H);
  grad.addColorStop(0, "rgba(23,23,22,0)");
  grad.addColorStop(0.5, "rgba(23,23,22,0.62)");
  grad.addColorStop(1, "rgba(23,23,22,0.94)");
  g.fillStyle = grad;
  g.fillRect(0, H - 84, W, 84);

  // top-left track index chip
  g.fillStyle = p.isNow ? "#ff4f1f" : "rgba(23,23,22,0.84)";
  g.fillRect(8, 8, 30, 22);
  g.fillStyle = p.isNow ? "#171716" : "#f4f3ef";
  g.font = "700 12px 'Helvetica Neue', Helvetica, Arial, sans-serif";
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText(String(p.i + 1).padStart(2, "0"), 23, 19.5);

  // top-right remove button on non-active sleeves
  if (!p.isNow) {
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

  // track title
  g.fillStyle = "#f4f3ef";
  g.textAlign = "left";
  g.textBaseline = "alphabetic";
  g.font = "600 15px 'Helvetica Neue', Helvetica, Arial, sans-serif";
  g.fillText(trimText(g, p.title, W - 24), 12, H - 30);

  // artist (left) + duration (right)
  g.fillStyle = "rgba(244,243,239,0.82)";
  g.font = "400 12.5px 'Helvetica Neue', Helvetica, Arial, sans-serif";
  g.textAlign = "right";
  g.fillText(p.durText, W - 12, H - 12);

  g.textAlign = "left";
  g.fillText(trimText(g, p.artist || "Unknown artist", W - 76), 12, H - 12);

  // crisp outer jacket border
  g.strokeStyle = p.isNow
    ? "#ff4f1f"
    : p.isHovered
      ? "#171716"
      : "rgba(23,23,22,0.32)";
  g.lineWidth = p.isNow ? 4 : p.isHovered ? 2.5 : 1.5;
  const inset = g.lineWidth / 2;
  g.strokeRect(inset, inset, W - g.lineWidth, H - g.lineWidth);
}

/* ---------- camera rig + unclipped shadow light tracking ---------- */
function CameraRig({
  scrollRef,
  isH,
}: {
  scrollRef: React.MutableRefObject<number>;
  isH: boolean;
}) {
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
function BinCrate({
  count,
  isH,
  bookendRef,
}: {
  count: number;
  isH: boolean;
  bookendRef: React.MutableRefObject<THREE.Group | null>;
}) {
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
  const slotCount = isH
    ? Math.max(16, count + 4, minVisibleSlots)
    : Math.max(48, count + 24, minVisibleSlots);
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
    const halfGap = GAP_H / 2;
    const backInnerX = leftOriginX - halfGap;
    const backLeftX = -worldW / 2;
    const backThick = Math.max(8, backInnerX - backLeftX);

    const innerHalfH = H / 2 + 6;
    const innerH = innerHalfH * 2;
    const wallThick = Math.max(8, worldH / 2 - innerHalfH);

    const slotStartX = backInnerX;
    const binEndX = slotStartX + slotLen;
    const fullLen = binEndX - backLeftX;
    const fullCenterX = (backLeftX + binEndX) / 2;
    const slotCenterX = slotStartX + slotLen / 2;

    const lastBaseX = leftOriginX + Math.max(0, count - 1) * STEP_H_FLAT;
    const restRearX = lastBaseX + W + BOOKEND_GAP;

    return (
      <group>
        {/* solid recessed base floor under the slotted plate */}
        <mesh position={[fullCenterX, 0, -FLAT_BIN_DEPTH - 1]} receiveShadow raycast={NO_RAYCAST}>
          <boxGeometry args={[fullLen, innerH + wallThick * 2, 2]} />
          <meshStandardMaterial color="#aeada7" roughness={0.92} />
        </mesh>

        {/* slotted index mat with dividers centered cleanly between face-up covers */}
        <mesh position={[slotCenterX, 0, -FLAT_BIN_DEPTH + 0.08]} receiveShadow raycast={NO_RAYCAST}>
          <planeGeometry args={[slotLen, innerH]} />
          <meshStandardMaterial map={baseFloorTex} roughness={0.92} />
        </mesh>

        {/* twin longitudinal anodized guide rails */}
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

        {/* top outer tray wall */}
        <mesh
          position={[fullCenterX, innerHalfH + wallThick / 2, -FLAT_BIN_DEPTH / 2]}
          castShadow
          receiveShadow
          raycast={NO_RAYCAST}
        >
          <boxGeometry args={[fullLen, wallThick, FLAT_BIN_DEPTH]} />
          <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-1" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-2" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-3" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-4" color={rimColor} roughness={0.8} />
          <meshStandardMaterial attach="material-5" color={innerColor} roughness={0.9} />
        </mesh>

        {/* bottom outer tray wall */}
        <mesh
          position={[fullCenterX, -(innerHalfH + wallThick / 2), -FLAT_BIN_DEPTH / 2]}
          castShadow
          receiveShadow
          raycast={NO_RAYCAST}
        >
          <boxGeometry args={[fullLen, wallThick, FLAT_BIN_DEPTH]} />
          <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-1" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-2" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-3" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-4" color={rimColor} roughness={0.8} />
          <meshStandardMaterial attach="material-5" color={innerColor} roughness={0.9} />
        </mesh>

        {/* inner slotted wall liners aligned to the flat cover gaps */}
        <mesh
          position={[slotCenterX, innerHalfH - 0.15, -FLAT_BIN_DEPTH / 2]}
          rotation={[Math.PI / 2, 0, 0]}
          receiveShadow
          raycast={NO_RAYCAST}
        >
          <planeGeometry args={[slotLen, FLAT_BIN_DEPTH]} />
          <meshStandardMaterial map={baseWallTex} roughness={0.9} />
        </mesh>
        <mesh
          position={[slotCenterX, -innerHalfH + 0.15, -FLAT_BIN_DEPTH / 2]}
          rotation={[-Math.PI / 2, 0, 0]}
          receiveShadow
          raycast={NO_RAYCAST}
        >
          <planeGeometry args={[slotLen, FLAT_BIN_DEPTH]} />
          <meshStandardMaterial map={baseWallTex} roughness={0.9} />
        </mesh>

        {/* left rim wall behind cover 01 */}
        <mesh
          position={[backInnerX - backThick / 2, 0, -FLAT_BIN_DEPTH / 2]}
          castShadow
          receiveShadow
          raycast={NO_RAYCAST}
        >
          <boxGeometry args={[backThick, innerH + wallThick * 2, FLAT_BIN_DEPTH]} />
          <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-1" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-2" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-3" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-4" color={rimColor} roughness={0.8} />
          <meshStandardMaterial attach="material-5" color={innerColor} roughness={0.9} />
        </mesh>

        {/* crisp dark rim hairlines separating outer bezel from recessed opening */}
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

        {/* closing wall at the far right end of the tray */}
        <mesh
          position={[binEndX + wallThick / 2, 0, -FLAT_BIN_DEPTH / 2]}
          castShadow
          receiveShadow
          raycast={NO_RAYCAST}
        >
          <boxGeometry args={[wallThick, innerH + wallThick * 2, FLAT_BIN_DEPTH]} />
          <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-1" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-2" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-3" color={innerColor} roughness={0.88} />
          <meshStandardMaterial attach="material-4" color={rimColor} roughness={0.8} />
          <meshStandardMaterial attach="material-5" color={innerColor} roughness={0.9} />
        </mesh>

        {/* sliding dark-graphite bookend clamp seated on the twin floor rails */}
        {count > 0 && (
          <group
            ref={(el) => {
              bookendRef.current = el;
            }}
            position={[
              restRearX + BOOKEND_THICK / 2,
              0,
              -FLAT_BIN_DEPTH + RAIL_H + FLAT_BOOKEND_H / 2,
            ]}
          >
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

            {[-RAIL_OFFSET, RAIL_OFFSET].map((ry) => (
              <mesh
                key={ry}
                position={[BOOKEND_THICK / 2 + 0.15, ry, -FLAT_BOOKEND_H / 2 + 5]}
                rotation={[0, Math.PI / 2, 0]}
                raycast={NO_RAYCAST}
              >
                <planeGeometry args={[10, 8]} />
                <meshBasicMaterial color="#232321" />
              </mesh>
            ))}
          </group>
        )}
      </group>
    );
  }

  // vertical mode (unchanged)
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

  const lastBaseY = topOriginY - Math.max(0, count - 1) * STEP_V;
  const restRearY = lastBaseY - THICK_V / 2 - BOOKEND_GAP;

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

      <mesh
        position={[-(innerHalfW + wallThick / 2), fullCenterY, -FLOOR_Z_V / 2]}
        castShadow
        receiveShadow
        raycast={NO_RAYCAST}
      >
        <boxGeometry args={[wallThick, fullLen, FLOOR_Z_V]} />
        <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-1" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-2" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-3" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-4" color={rimColor} roughness={0.8} />
        <meshStandardMaterial attach="material-5" color={innerColor} roughness={0.9} />
      </mesh>

      <mesh
        position={[innerHalfW + wallThick / 2, fullCenterY, -FLOOR_Z_V / 2]}
        castShadow
        receiveShadow
        raycast={NO_RAYCAST}
      >
        <boxGeometry args={[wallThick, fullLen, FLOOR_Z_V]} />
        <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-1" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-2" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-3" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-4" color={rimColor} roughness={0.8} />
        <meshStandardMaterial attach="material-5" color={innerColor} roughness={0.9} />
      </mesh>

      <mesh
        position={[-innerHalfW + 0.15, slotCenterY, -FLOOR_Z_V / 2]}
        rotation={[0, Math.PI / 2, 0]}
        receiveShadow
        raycast={NO_RAYCAST}
      >
        <planeGeometry args={[FLOOR_Z_V, slotLen]} />
        <meshStandardMaterial map={baseWallTex} roughness={0.9} />
      </mesh>
      <mesh
        position={[innerHalfW - 0.15, slotCenterY, -FLOOR_Z_V / 2]}
        rotation={[0, -Math.PI / 2, 0]}
        receiveShadow
        raycast={NO_RAYCAST}
      >
        <planeGeometry args={[FLOOR_Z_V, slotLen]} />
        <meshStandardMaterial map={baseWallTex} roughness={0.9} />
      </mesh>

      <mesh
        position={[0, backInnerY + backThick / 2, -FLOOR_Z_V / 2]}
        castShadow
        receiveShadow
        raycast={NO_RAYCAST}
      >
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

      <mesh
        position={[0, binBottomY - wallThick / 2, -FLOOR_Z_V / 2]}
        castShadow
        receiveShadow
        raycast={NO_RAYCAST}
      >
        <boxGeometry args={[innerW + wallThick * 2, wallThick, FLOOR_Z_V]} />
        <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-1" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-2" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-3" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-4" color={rimColor} roughness={0.8} />
        <meshStandardMaterial attach="material-5" color={innerColor} roughness={0.9} />
      </mesh>

      {count > 0 && (
        <group
          ref={(el) => {
            bookendRef.current = el;
          }}
          position={[0, restRearY - BOOKEND_THICK / 2, -H + BOOKEND_H_V / 2]}
        >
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

          {[-RAIL_OFFSET, RAIL_OFFSET].map((rx) => (
            <mesh
              key={rx}
              position={[rx, -BOOKEND_THICK / 2 - 0.15, -BOOKEND_H_V / 2 + 14]}
              rotation={[Math.PI / 2, 0, 0]}
              raycast={NO_RAYCAST}
            >
              <planeGeometry args={[8, 20]} />
              <meshBasicMaterial color="#232321" />
            </mesh>
          ))}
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

/* ---------- single 3D vinyl sleeve (face-up horizontal OR upright vertical) ---------- */
function Sleeve3D(p: {
  i: number;
  isH: boolean;
  isNow: boolean;
  isHovered: boolean;
  ignorePointer: React.MutableRefObject<boolean>;
  extractRef: React.MutableRefObject<ExtractState | null>;
  liveFrac: number;
  title: string;
  artist: string;
  durText: string;
  art: string | null;
  grooveTex: THREE.Texture;
  onGroupRef: (el: THREE.Group | null) => void;
  onHitRef: (el: THREE.Group | null) => void;
  onDiscRef: (el: THREE.Mesh | null) => void;
  getGroup: () => THREE.Group | null;
  onHover: (i: number) => void;
  onClick: () => void;
  onRemove: () => void;
}) {
  const { i, isH, isNow, isHovered, ignorePointer, extractRef, liveFrac, title, artist, durText, art, grooveTex } = p;
  const { size } = useThree();
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [removeHovered, setRemoveHovered] = useState(false);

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

  useEffect(() => () => {
    spineTex.dispose();
    coverTex.dispose();
  }, [spineTex, coverTex]);

  useEffect(() => {
    if (isH) return;
    drawTopEdge(spineCanvas, { i, title, durText, isNow, isHovered });
    spineTex.needsUpdate = true;
  }, [spineCanvas, spineTex, isH, i, title, durText, isNow, isHovered]);

  useEffect(() => {
    if (isH) {
      drawFlatCoverFace(coverCanvas, {
        i,
        title,
        artist,
        durText,
        isNow,
        isHovered,
        isRemoveHovered: !isNow && removeHovered,
        img,
      });
    } else {
      drawCoverFace(coverCanvas, { title, artist, isNow, img });
    }
    coverTex.needsUpdate = true;
  }, [coverCanvas, coverTex, isH, i, title, artist, durText, isNow, isHovered, removeHovered, img]);

  useEffect(() => {
    if (isNow && removeHovered) setRemoveHovered(false);
  }, [isNow, removeHovered]);

  const unitPx = isH ? size.height / H_WORLD_H : 1;
  const worldW = isH ? size.width / unitPx : size.width;
  const basePos = isH
    ? -worldW / 2 + LEFT_PAD_H + i * STEP_H_FLAT
    : size.height / 2 - TOP_PAD - i * STEP_V;

  const isOverFlatRemove = (local: THREE.Vector3) =>
    !isNow && local.x >= W - 40 && local.x <= W + 4 && local.y >= H / 2 - 40 && local.y <= H / 2 + 4;

  const handleOver = (e: ThreeEvent<PointerEvent>) => {
    e.stopPropagation();
    if (!ignorePointer.current && !extractRef.current) p.onHover(i);
  };

  const handleFlatMove = (e: ThreeEvent<PointerEvent>) => {
    e.stopPropagation();
    if (!ignorePointer.current && !extractRef.current) p.onHover(i);
    if (isNow) return;
    const grp = p.getGroup();
    if (!grp) return;
    const local = grp.worldToLocal(e.point.clone());
    const over = isOverFlatRemove(local);
    setRemoveHovered((prev) => (prev === over ? prev : over));
  };

  const handleFlatOut = () => {
    setRemoveHovered(false);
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
    const grp = p.getGroup();
    if (!grp) return;
    const local = grp.worldToLocal(e.point.clone());
    if (isH) {
      if (isOverFlatRemove(local)) {
        p.onRemove();
        return;
      }
      p.onClick();
      return;
    }
    if (!isNow && e.face?.materialIndex === 2 && local.x > W / 2 - 22) {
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
        rotation={[0, 0, 0]}
        onPointerOver={handleOver}
        onPointerMove={handleFlatMove}
        onPointerOut={handleFlatOut}
        onClick={handleJacketClick}
      >
        {/* grooved vinyl disc tucked inside the jacket, peeking out the right edge on hover */}
        <mesh
          ref={p.onDiscRef}
          position={[W / 2 - 2, 0, -1.5]}
          rotation={[Math.PI / 2, 0, 0]}
          castShadow
          receiveShadow
        >
          <cylinderGeometry args={[DISC_R, DISC_R, 1.6, 64]} />
          <meshStandardMaterial map={grooveTex} roughness={0.45} />
        </mesh>

        {/* flat face-up 3D cardboard jacket */}
        <mesh position={[W / 2, 0, 0]} castShadow receiveShadow>
          <boxGeometry args={[W, H, THICK_H]} />
          <meshStandardMaterial attach="material-0" color={sideColor} roughness={0.9} />
          <meshStandardMaterial attach="material-1" color={sideColor} roughness={0.9} />
          <meshStandardMaterial attach="material-2" color={sideColor} roughness={0.9} />
          <meshStandardMaterial attach="material-3" color={sideColor} roughness={0.9} />
          <meshStandardMaterial attach="material-4" map={coverTex} roughness={0.82} />
          <meshStandardMaterial attach="material-5" color="#d2d1cc" roughness={0.9} />
        </mesh>

        {/* live progress bar along the bottom edge of the active cover */}
        {isNow && (
          <group position={[W / 2, -H / 2 + 2.5, THICK_H / 2 + 0.25]}>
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
    );
  }

  // vertical mode (unchanged)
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
        onClick={handleJacketClick}
      >
        <mesh
          ref={p.onDiscRef}
          position={[0, -DISC_R - 2, -4.75]}
          rotation={[Math.PI / 2, 0, 0]}
          castShadow
          receiveShadow
        >
          <cylinderGeometry args={[DISC_R, DISC_R, 1.6, 64]} />
          <meshStandardMaterial map={grooveTex} roughness={0.45} />
        </mesh>

        <mesh position={[0, -H / 2, 0]} castShadow receiveShadow>
          <boxGeometry args={[W, H, THICK_V]} />
          <meshStandardMaterial attach="material-0" color={sideColor} roughness={0.9} />
          <meshStandardMaterial attach="material-1" color={sideColor} roughness={0.9} />
          <meshStandardMaterial attach="material-2" map={spineTex} roughness={0.85} />
          <meshStandardMaterial attach="material-3" color={sideColor} roughness={0.9} />
          <meshStandardMaterial attach="material-4" map={coverTex} roughness={0.82} />
          <meshStandardMaterial attach="material-5" color="#d2d1cc" roughness={0.9} />
        </mesh>

        {isNow && (
          <group position={[0, 0.3, THICK_V / 2 - 1.5]} rotation={[-Math.PI / 2, 0, 0]}>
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
    </>
  );
}

/* ---------- single synchronized animation controller for sleeves + clamp + projections ---------- */
function CrateScene(p: {
  queue: QueueTrack[];
  idx: number;
  isH: boolean;
  hoverIdx: number | null;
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
  info: (t: QueueTrack) => { title: string; artist: string };
  fmt: (s: number) => string;
  onHover: (i: number) => void;
  onClearHover: () => void;
  onRequestSelect: (i: number) => void;
  onLaunch?: (i: number, origin: DiscLaunch) => void;
  onDropTargets?: (seq: number, targets: DropTarget[]) => void;
  onRemove: (i: number) => void;
}) {
  const { queue, isH, hoverIdx, activeOnPlatterId, flyingId, hiddenSleeveIds, pendingDrop, scrollRef, extractRef } = p;
  const { size, camera, gl } = useThree();
  const groupRefs = useRef<(THREE.Group | null)[]>([]);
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

  // Project resting flat face-up cover centers for Library -> horizontal Queue flying sleeves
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
      .map((id) => queue.findIndex((t) => t.id === id))
      .filter((k) => k >= 0);

    if (!idxs.length) {
      onDropTargetsRef.current?.(pendingDrop.seq, []);
      return;
    }

    const firstI = idxs[0];
    const lastI = idxs[Math.min(idxs.length, MAX_FLY_FRAME) - 1];
    const maxScroll = Math.max(0, horizontalContentSpan(queue.length) - worldW);

    const slotMin = Math.max(0, LEFT_PAD_H + firstI * STEP_H_FLAT - 18);
    const slotMax = LEFT_PAD_H + lastI * STEP_H_FLAT + W + BOOKEND_GAP + BOOKEND_THICK + 32;
    let nextScroll = scrollRef.current;
    if (slotMin < nextScroll) nextScroll = slotMin;
    else if (slotMax > nextScroll + worldW) nextScroll = slotMax - worldW;
    nextScroll = Math.max(0, Math.min(maxScroll, nextScroll));
    scrollRef.current = nextScroll;

    const rect = gl.domElement.getBoundingClientRect();
    const targets: DropTarget[] = pendingDrop.ids.slice(0, MAX_FLY_FRAME).map((trackId) => {
      const i = queue.findIndex((t) => t.id === trackId);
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
  }, [isH, pendingDrop, queue, size.width, size.height, gl, scrollRef]);

  useFrame((_, dtRaw) => {
    const dt = Math.min(dtRaw, 0.05);
    const k = Math.min(1, dt * 13);
    const unitPx = isH ? size.height / H_WORLD_H : 1;
    const worldW = isH ? size.width / unitPx : size.width;
    const count = queue.length;
    const map = animMap.current;
    const prevHidden = prevHiddenRef.current;

    if (map.size > count + 8) {
      const liveIds = new Set(queue.map((t) => t.id));
      for (const id of map.keys()) {
        if (!liveIds.has(id)) map.delete(id);
      }
    }

    if (isH) {
      const leftOriginX = -worldW / 2 + LEFT_PAD_H;

      for (let i = 0; i < count; i++) {
        const t = queue[i];
        const baseX = leftOriginX + i * STEP_H_FLAT;
        let s = map.get(t.id);
        if (!s) {
          s = { pos: baseX, rot: 0, tz: FLAT_REST_Z, discPeek: 0 };
          map.set(t.id, s);
        }

        // Tactile settle drop when a flying cover lands from Library
        if (prevHidden.has(t.id) && !hiddenSet.has(t.id)) {
          s.tz = FLAT_REST_Z + 20;
        }

        s.pos += (baseX - s.pos) * k;
        const targetZ = hoverIdx === i ? FLAT_HOVER_Z : FLAT_REST_Z;
        s.tz += (targetZ - s.tz) * k;

        // Only slide the vinyl disc out once the sleeve is clear of neighbors
        const clearOfNeighbors = s.tz > FLAT_REST_Z + 12;
        const targetPeek = hoverIdx === i && clearOfNeighbors ? FLAT_DISC_PEEK : 0;
        const peekRate = Math.min(1, dt * (hoverIdx === i ? 12 : 20));
        s.discPeek += (targetPeek - s.discPeek) * peekRate;

        const isSleeveHidden = hiddenSet.has(t.id);
        const grp = groupRefs.current[i];
        if (grp) {
          grp.visible = !isSleeveHidden;
          grp.position.set(s.pos, 0, s.tz);
          grp.rotation.set(0, 0, 0);
        }
        const dm = discRefs.current[i];
        if (dm) {
          dm.visible = !isSleeveHidden;
          dm.position.x = W / 2 - 2 + s.discPeek;
        }
      }

      prevHiddenRef.current = hiddenSet;

      if (bookendRef.current && count > 0) {
        const last = map.get(queue[count - 1].id)!;
        const discRight = last.pos + W / 2 - 2 + last.discPeek + DISC_R;
        const targetRearX = Math.max(last.pos + W + BOOKEND_GAP, discRight + 6);
        const targetCenterX = targetRearX + BOOKEND_THICK / 2;
        bookendRef.current.position.x += (targetCenterX - bookendRef.current.position.x) * k;
      }
      return;
    }

    // vertical mode (unchanged)
    const origin = size.height / 2 - TOP_PAD;
    const ex = extractRef.current;
    const exIdx = ex ? queue.findIndex((t) => t.id === ex.id) : -1;
    if (ex && exIdx === -1) extractRef.current = null;

    for (let i = 0; i < count; i++) {
      const t = queue[i];
      let s = map.get(t.id);
      if (!s) {
        s = {
          pos: origin - i * STEP_V,
          rot: Math.PI / 2,
          tz: 0,
          discPeek: -2,
        };
        map.set(t.id, s);
      }

      const isActiveTarget = ex && exIdx === i ? true : hoverIdx === i;
      const rate = ex && exIdx === i ? Math.min(1, dt * 20) : k;
      const targetRot = isActiveTarget ? 0 : Math.PI / 2;
      const targetTz = isActiveTarget ? 2 : 0;
      s.rot = Math.max(0, Math.min(Math.PI / 2, s.rot + (targetRot - s.rot) * rate));
      s.tz += (targetTz - s.tz) * rate;
    }

    prevHiddenRef.current = hiddenSet;

    let prevPos = 0;
    let prevRot = Math.PI / 2;

    for (let i = 0; i < count; i++) {
      const t = queue[i];
      const s = map.get(t.id)!;
      const basePos = origin - i * STEP_V;
      let nextPos = basePos;

      if (i > 0) {
        const minSep = Math.max(STEP_V, frontExtentV(prevRot) + backExtentV(s.rot) + GAP);
        nextPos = Math.min(basePos, prevPos - minSep);
      }
      s.pos = nextPos;

      const isExtractingThis = ex && exIdx === i;
      const isDiscHidden = t.id === flyingId || t.id === activeOnPlatterId;
      const isSleeveHidden = hiddenSet.has(t.id);
      const targetPeek = isExtractingThis ? 15 : hoverIdx === i ? 15 : -2;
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
        grp.rotation.set(s.rot, 0, 0);
      }
      const hit = hitGroupRefs.current[i];
      if (hit) hit.position.y = s.pos;
      const dm = discRefs.current[i];
      if (dm) {
        dm.visible = !isDiscHidden;
        dm.position.y = -DISC_R + s.discPeek;
      }

      prevPos = nextPos;
      prevRot = s.rot;
    }

    if (bookendRef.current && count > 0) {
      const last = map.get(queue[count - 1].id)!;
      const openFrac = Math.cos(last.rot);
      const bGap = BOOKEND_GAP + (GAP - BOOKEND_GAP) * openFrac;
      const rearY = last.pos - frontExtentV(last.rot) - bGap;
      bookendRef.current.position.y = rearY - BOOKEND_THICK / 2;
    }

    if (ex && !ex.fired && exIdx >= 0) {
      ex.elapsed += dt;
      const t = queue[exIdx];
      const s = map.get(t.id)!;
      const grp = groupRefs.current[exIdx];
      const dm = discRefs.current[exIdx];

      if (grp && dm && (s.rot < 0.14 || ex.elapsed >= 0.22)) {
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
      <BinCrate count={queue.length} isH={isH} bookendRef={bookendRef} />
      {queue.map((t, i) => {
        const ti = p.info(t);
        return (
          <Sleeve3D
            key={t.id}
            i={i}
            isH={isH}
            isNow={i === p.idx}
            isHovered={hoverIdx === i}
            ignorePointer={p.ignorePointer}
            extractRef={extractRef}
            liveFrac={p.liveFrac}
            title={ti.title}
            artist={ti.artist}
            durText={t.duration ? p.fmt(t.duration) : "--:--"}
            art={p.arts[t.key] ?? null}
            grooveTex={p.grooveTex}
            onGroupRef={(el) => {
              groupRefs.current[i] = el;
            }}
            onHitRef={(el) => {
              hitGroupRefs.current[i] = el;
            }}
            onDiscRef={(el) => {
              discRefs.current[i] = el;
            }}
            getGroup={() => groupRefs.current[i] ?? null}
            onHover={p.onHover}
            onClick={() => p.onRequestSelect(i)}
            onRemove={() => p.onRemove(i)}
          />
        );
      })}
    </>
  );
}

/* ---------- main queue staging bay (vertical tray OR face-up horizontal rail) ---------- */
export default function QueueBin(p: Props) {
  const {
    open,
    queue,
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
    info,
    fmt,
  } = p;

  const isH = orientation === "horizontal";

  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const wellRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef(0);
  const lenRef = useRef(queue.length);
  const ignorePointer = useRef(false);
  const extractRef = useRef<ExtractState | null>(null);
  const lastMouse = useRef<{ x: number; y: number } | null>(null);
  const wheelAccum = useRef(0);
  const grooveTex = useMemo(makeGrooveTex, []);

  lenRef.current = queue.length;
  const safeHover = hoverIdx !== null && hoverIdx < queue.length ? hoverIdx : null;

  useEffect(() => () => grooveTex.dispose(), [grooveTex]);

  useEffect(() => {
    const el = wellRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!lenRef.current || extractRef.current) return;

      // Face-up horizontal tray: smooth wheel scrolling left/right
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

      // Vertical spine tray: step sleeves one track at a time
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

  useEffect(() => {
    const el = wellRef.current;
    if (!el) return;

    if (isH) {
      const unitPx = Math.max(0.2, el.clientHeight / H_WORLD_H);
      const worldW = el.clientWidth / unitPx;
      const maxScroll = Math.max(0, horizontalContentSpan(queue.length) - worldW);
      if (scrollRef.current > maxScroll) scrollRef.current = maxScroll;
      return;
    }

    const viewSpan = el.clientHeight;
    if (safeHover === null) {
      const contentSpan =
        TOP_PAD +
        Math.max(0, queue.length - 1) * STEP_V +
        THICK_V / 2 +
        BOOKEND_GAP +
        BOOKEND_THICK +
        40;
      const maxScroll = Math.max(0, contentSpan - viewSpan);
      if (scrollRef.current > maxScroll) scrollRef.current = maxScroll;
      return;
    }

    const contentSpan =
      TOP_PAD +
      Math.max(0, queue.length - 1) * STEP_V +
      H +
      GAP +
      BOOKEND_THICK +
      28;
    const maxScroll = Math.max(0, contentSpan - viewSpan);
    const slotStart = safeHover === 0 ? 0 : Math.max(0, TOP_PAD + safeHover * STEP_V - 22);
    const slotEnd = TOP_PAD + safeHover * STEP_V + H + GAP + BOOKEND_THICK + 20;
    let next = scrollRef.current;
    if (slotStart < next) next = slotStart;
    else if (slotEnd > next + viewSpan) next = slotEnd - viewSpan;
    scrollRef.current = Math.max(0, Math.min(maxScroll, next));
  }, [safeHover, queue.length, isH]);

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

  const handleRequestSelect = (i: number) => {
    const t = queue[i];
    if (!t) return;
    if (isH || i === idx || !p.onLaunch || !open || prefersReducedMotion()) {
      p.onJump(i);
      return;
    }
    setHoverIdx(i);
    extractRef.current = { id: t.id, elapsed: 0, fired: false };
    p.onExtractStart?.(i);
  };

  const totalSecs = queue.reduce((sum, t) => sum + (t.duration || 0), 0);
  const showCanvas = isH || queue.length > 0;
  const hostClass =
    variant === "embedded"
      ? "hq-bin-host"
      : "tray" + (open ? " open" : "");

  return (
    <aside className={hostClass}>
      <div className="tray-head">
        <div className="tray-meta">
          <h2>{title}</h2>
          <span>{queue.length} · {fmt(totalSecs)}</span>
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
          if (!extractRef.current) setHoverIdx(null);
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
              if (!extractRef.current) setHoverIdx(null);
            }}
          >
            <color attach="background" args={["#cac9c3"]} />
            <CameraRig scrollRef={scrollRef} isH={isH} />
            <HoverCatch
              count={queue.length}
              isH={isH}
              hoverIdx={safeHover}
              ignorePointer={ignorePointer}
              extractRef={extractRef}
              onClear={() => setHoverIdx(null)}
            />
            <ambientLight intensity={1.45} />
            <CrateScene
              queue={queue}
              idx={idx}
              isH={isH}
              hoverIdx={safeHover}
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
              info={info}
              fmt={fmt}
              onHover={setHoverIdx}
              onClearHover={() => setHoverIdx(null)}
              onRequestSelect={handleRequestSelect}
              onLaunch={p.onLaunch}
              onDropTargets={p.onDropTargets}
              onRemove={(i) => {
                if (extractRef.current?.id === queue[i]?.id) extractRef.current = null;
                p.onRemove(i);
                if (safeHover === i) setHoverIdx(null);
              }}
            />
          </Canvas>
        )}

        {queue.length === 0 && (
          <p className={isH ? "hq-empty-overlay" : "empty"}>{emptyText}</p>
        )}
      </div>
    </aside>
  );
}
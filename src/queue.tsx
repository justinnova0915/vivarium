import { Canvas, useFrame, useThree } from "@react-three/fiber";
import type { ThreeEvent } from "@react-three/fiber";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { registerImage } from "./Inspect";
import type { InspectOrigin, InspectPhase } from "./Inspect";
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
  slotRightX?: number;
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

export type ExtractRequest = {
  id: string;
  seq: number;
};

export type OriginGetter = (id: string) => InspectOrigin | null;

type RepeatMode = "off" | "all" | "one";
type Orientation = "vertical" | "horizontal";

type SleeveAnim = {
  pos: number;
  rotX: number;
  tz: number;
  discPeek: number;
};

type ProxyFlight = {
  mode: "enter" | "exit";
  id: string;
  startMs: number;
  durationMs: number;
  startRotX: number;
};

type OccluderBox = {
  x: number;
  y: number;
  z: number;
  w: number;
  h: number;
  d: number;
  rotX: number;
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
  inspectedId?: string | null;
  inspectPhase?: InspectPhase;
  hideInspected?: boolean;
  quietHideId?: string | null;
  paused?: boolean;
  originGetterRef?: React.MutableRefObject<OriginGetter | null>;
  hiddenSleeveIds?: string[];
  pendingDrop?: PendingDrop | null;
  extractReq?: ExtractRequest | null;
  onDropTargets?: (seq: number, targets: DropTarget[]) => void;
  fmt: (s: number) => string;
  onInspect?: (i: number, origin?: InspectOrigin) => void;
  onJump?: (i: number, trackIdx?: number) => void;
  onQueueSingle?: (track: QueueTrack, artKey: string) => void;
  onExtractStart?: (i: number, trackIdx?: number) => void;
  onLaunch?: (i: number, origin: DiscLaunch) => void;
  onRemove?: (i: number) => void;
  onReorder?: (from: number, to: number) => void;
  onShuffle: () => void;
  onCycleRepeat: () => void;
  onClear: () => void;
};

const W = 256;
const H = 256;
const HIT_CROSS_PAD = 24;

// Hollow two-card jacket dimensions (open right +X in both vertical crate and horizontal rail)
const CARD_T = 1.0;
const CAVITY = 2.0;
const WALL_W = 2.0;
const THICK_V = CARD_T * 2 + CAVITY; // 4
const THICK_H = CARD_T * 2 + CAVITY; // 4
const DISC_THICK = 1.2;
const DISC_R = W * 0.45;
const DISC_BASE_X = -2;

const DEG = Math.PI / 180;
const REST_RX = 70 * DEG; // leaning back 20° from upright so the front cover tips toward the viewer
const STEP_V = 24;
const GAP_H = 20;
const STEP_H_FLAT = W + GAP_H;
const GAP = 8;
const TOP_PAD = 28;
const LEFT_PAD_H = 24;
const H_WORLD_H = H + 32;
const FOV = 28;
const H_MAX_HALF_ANGLE = 8 * DEG;
const WHEEL_STEP = 45;
const MAX_FLY_FRAME = 4;

// Synced with Inspect.tsx flight durations so the shadow proxy follows the flying jacket
const INSPECT_ENTER_MS = 380;
const INSPECT_EXIT_MS = 320;

// Vertical leaning crate dimensions (floor meets the bottom edge of a 70° sleeve)
const BACK_CLEAR = 18;
const RAIL_H = 3;
const FLOOR_Z_V = Math.ceil(H * Math.sin(REST_RX) + (THICK_V / 2) * Math.cos(REST_RX)) + RAIL_H;
const RAIL_OFFSET = 74;
const BOOKEND_THICK = 14;
const BOOKEND_GAP = 4;
const BOOKEND_H_V = FLOOR_Z_V - RAIL_H - 14;
const REST_DEPTH_Y = H * Math.cos(REST_RX) + (THICK_V / 2) * Math.sin(REST_RX);

// Horizontal shallow face-up display tray dimensions (disc peeks out right +X above neighbors)
const FLAT_BIN_DEPTH = 32;
const FLAT_REST_Z = -FLAT_BIN_DEPTH + RAIL_H + THICK_H / 2;
const FLAT_HOVER_Z = -10;
const FLAT_BOOKEND_H = 26;
const FLAT_DISC_PEEK = 46;

const Z_PLANE = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
const TMP_PT = new THREE.Vector3();
const TMP_SLOT = new THREE.Vector3();
const TMP_SLOT_R = new THREE.Vector3();
const TMP_DISC = new THREE.Vector3();
const TMP_EDGE = new THREE.Vector3();
const TMP_ORIGIN_C = new THREE.Vector3();
const TMP_ORIGIN_E = new THREE.Vector3();
const TMP_UNPROJ = new THREE.Vector3();
const TMP_DIR = new THREE.Vector3();
const TMP_NDC = new THREE.Vector2();
const NO_RAYCAST = () => null;

const easeOutQuart = (t: number) => 1 - Math.pow(1 - t, 4);
const easeInOutCubic = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

const minSepV = (prevRot: number, currRot: number) => {
  const halfT = THICK_V / 2;
  let req = STEP_V;

  if (prevRot > 0.005 && currRot > 0.005) {
    const sinP = Math.sin(prevRot);
    const sinC = Math.sin(currRot);
    const zPrevTop = halfT * Math.cos(prevRot);
    const zPrevBot = -H * sinP + halfT * Math.cos(prevRot);
    const zCurrTop = -halfT * Math.cos(currRot);
    const zCurrBot = -H * sinC - halfT * Math.cos(currRot);
    const zHi = Math.min(zPrevTop, zCurrTop);
    const zLo = Math.max(zPrevBot, zCurrBot);
    if (zLo <= zHi) {
      const sepAt = (z: number) => {
        const tP = Math.max(0, Math.min(H, (halfT * Math.cos(prevRot) - z) / sinP));
        const tC = Math.max(0, Math.min(H, (-halfT * Math.cos(currRot) - z) / sinC));
        return tP * Math.cos(prevRot) - tC * Math.cos(currRot) + halfT * (sinP + sinC);
      };
      req = Math.max(req, sepAt(zLo), sepAt(zHi));
    }
  } else if (prevRot > 0.005 && currRot <= 0.005) {
    const tPrev = (halfT * Math.cos(prevRot) + halfT) / Math.sin(prevRot);
    req = Math.max(req, tPrev * Math.cos(prevRot) + halfT * Math.sin(prevRot));
  }

  if (prevRot < REST_RX - 0.001) {
    const openFrac = Math.max(0, Math.min(1, (REST_RX - prevRot) / REST_RX));
    const fullSpread = Math.max(STEP_V, H * Math.cos(prevRot) + GAP + halfT * Math.sin(currRot));
    const blended = STEP_V + (fullSpread - STEP_V) * Math.min(1, openFrac * 1.6);
    req = Math.max(req, blended);
  }

  return req;
};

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

function isOverInspectChrome(x: number, y: number) {
  const selectors = [".insp-close", ".insp-bar"];
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (!el) continue;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
      return true;
    }
  }
  return false;
}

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

function drawCoverFace(
  c: HTMLCanvasElement,
  p: {
    i: number;
    item: QueueSleeve;
    durText: string;
    isNow: boolean;
    isHovered: boolean;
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

  // Vertical leaning crate: pure unobstructed cover art with no overlay text, header strip, or cards.
  if (!p.flatMode) {
    g.strokeStyle = p.isNow ? "#ff4f1f" : p.isHovered ? "#171716" : "rgba(23,23,22,0.28)";
    g.lineWidth = p.isNow ? 4 : p.isHovered ? 2.5 : 1.5;
    const inset = g.lineWidth / 2;
    g.strokeRect(inset, inset, W - g.lineWidth, H - g.lineWidth);
    return;
  }

  // Horizontal rail: stays face-up with title on cover.
  const grad = g.createLinearGradient(0, H - 84, 0, H);
  grad.addColorStop(0, "rgba(23,23,22,0)");
  grad.addColorStop(0.5, "rgba(23,23,22,0.62)");
  grad.addColorStop(1, "rgba(23,23,22,0.94)");
  g.fillStyle = grad;
  g.fillRect(0, H - 84, W, 84);

  g.fillStyle = p.isNow ? "#ff4f1f" : "rgba(23,23,22,0.84)";
  g.fillRect(8, 8, 30, 22);
  g.fillStyle = p.isNow ? "#171716" : "#f4f3ef";
  g.font = "700 12px 'Helvetica Neue', Helvetica, Arial, sans-serif";
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText(String(p.i + 1).padStart(2, "0"), 23, 19.5);

  if (p.item.kind === "single") {
    g.fillStyle = "#e8e7e3";
    g.fillRect(42, 8, 36, 22);
    g.fillStyle = "#171716";
    g.font = "700 10px 'Helvetica Neue', Helvetica, Arial, sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText("CUT", 60, 19.5);
  }

  g.fillStyle = "#f4f3ef";
  g.textAlign = "left";
  g.textBaseline = "alphabetic";
  g.font = "600 15px 'Helvetica Neue', Helvetica, Arial, sans-serif";
  g.fillText(trimText(g, p.item.title, W - 24), 12, H - 30);

  g.fillStyle = "rgba(244,243,239,0.82)";
  g.font = "400 12.5px 'Helvetica Neue', Helvetica, Arial, sans-serif";
  g.textAlign = "right";
  const rightMeta = p.item.kind === "release" && p.item.tracks.length > 1
    ? `${p.item.tracks.length} TRK · ${p.durText}`
    : p.durText;
  g.fillText(rightMeta, W - 12, H - 12);

  g.textAlign = "left";
  g.fillText(trimText(g, p.item.artist || "Unknown artist", W - 104), 12, H - 12);

  g.strokeStyle = p.isNow ? "#ff4f1f" : p.isHovered ? "#171716" : "rgba(23,23,22,0.32)";
  g.lineWidth = p.isNow ? 4 : p.isHovered ? 2.5 : 1.5;
  const inset = g.lineWidth / 2;
  g.strokeRect(inset, inset, W - g.lineWidth, H - g.lineWidth);
}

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
        light.position.set(cam.position.x - 160, 220, 560);
        light.target.position.set(cam.position.x, 0, 0);
      } else {
        light.position.set(-260, cam.position.y + 100, 680);
        light.target.position.set(0, cam.position.y, 0);
      }
      light.target.updateMatrixWorld();

      const sCam = light.shadow.camera;
      const wantLeft = isH ? -worldW * 0.65 : -380;
      const wantRight = isH ? worldW * 0.65 : 380;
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
      position={isH ? [-160, 220, 560] : [-260, 100, 680]}
      intensity={2.05}
      castShadow
      shadow-mapSize={[1024, 1024]}
      shadow-radius={3}
      shadow-camera-left={isH ? -1600 : -380}
      shadow-camera-right={isH ? 1600 : 380}
      shadow-camera-top={isH ? 360 : 800}
      shadow-camera-bottom={isH ? -360 : -800}
      shadow-camera-near={50}
      shadow-camera-far={2400}
      shadow-bias={-0.0005}
      shadow-normalBias={1}
    />
  );
}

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

  // Vertical crate mode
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
  const restRearY = topOriginY - Math.max(0, count - 1) * STEP_V - REST_DEPTH_Y - BOOKEND_GAP;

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
        <group ref={(el) => { bookendRef.current = el; }} position={[0, restRearY - BOOKEND_THICK / 2, -FLOOR_Z_V + RAIL_H + BOOKEND_H_V / 2]}>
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

function HoverCatch(p: {
  count: number;
  isH: boolean;
  hoverIdx: number | null;
  ignorePointer: React.MutableRefObject<boolean>;
  extractRef: React.MutableRefObject<ExtractState | null>;
  inspectedIdRef: React.MutableRefObject<string | null>;
  onClear: () => void;
}) {
  const { size } = useThree();
  const push = H + GAP - STEP_V;
  const openExtra = p.hoverIdx !== null ? push : 0;
  const stackTopY = size.height / 2 - TOP_PAD + 12;
  const stackBottomY =
    size.height / 2 - TOP_PAD - Math.max(0, p.count - 1) * STEP_V - openExtra - REST_DEPTH_Y - 28;

  return (
    <mesh
      position={[0, 0, -300]}
      onPointerMove={(e) => {
        if (p.ignorePointer.current || p.extractRef.current || p.inspectedIdRef.current || p.hoverIdx === null) return;
        if (p.isH) {
          p.onClear();
          return;
        }
        if (!e.ray.intersectPlane(Z_PLANE, TMP_PT)) return;
        const inLeft = TMP_PT.x >= -(W + HIT_CROSS_PAD) / 2;
        const inRight = TMP_PT.x <= (W + HIT_CROSS_PAD) / 2 + FLAT_DISC_PEEK;
        const inY = TMP_PT.y <= stackTopY && TMP_PT.y >= stackBottomY;
        if (!inLeft || !inRight || !inY) p.onClear();
      }}
    >
      <planeGeometry args={[24000, 12000]} />
      <meshBasicMaterial transparent opacity={0} depthWrite={false} />
    </mesh>
  );
}

function Sleeve3D(p: {
  i: number;
  item: QueueSleeve;
  isH: boolean;
  isNow: boolean;
  isHovered: boolean;
  isSleeveHidden: boolean;
  isDiscHidden: boolean;
  ignorePointer: React.MutableRefObject<boolean>;
  extractRef: React.MutableRefObject<ExtractState | null>;
  inspectedIdRef: React.MutableRefObject<string | null>;
  liveFrac: number;
  durText: string;
  art: string | null;
  grooveTex: THREE.Texture;
  onGroupRef: (el: THREE.Group | null) => void;
  onHitRef: (el: THREE.Group | null) => void;
  onDiscRef: (el: THREE.Mesh | null) => void;
  onHover: (i: number) => void;
  onClick: () => void;
}) {
  const {
    i,
    item,
    isH,
    isNow,
    isHovered,
    isSleeveHidden,
    isDiscHidden,
    ignorePointer,
    extractRef,
    inspectedIdRef,
    liveFrac,
    durText,
    art,
    grooveTex,
  } = p;
  const { size, invalidate } = useThree();
  const [img, setImg] = useState<HTMLImageElement | null>(null);

  useEffect(() => {
    if (!art) {
      setImg(null);
      return;
    }
    let dead = false;
    const el = new Image();
    if (!art.startsWith("blob:") && !art.startsWith("data:")) el.crossOrigin = "anonymous";
    el.onload = () => {
      if (!dead) {
        registerImage(art, el);
        setImg(el);
      }
    };
    el.src = art;
    return () => {
      dead = true;
    };
  }, [art]);

  const coverCanvas = useMemo(() => document.createElement("canvas"), []);
  const coverTex = useMemo(() => {
    const t = new THREE.CanvasTexture(coverCanvas);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    return t;
  }, [coverCanvas]);

  useEffect(() => () => coverTex.dispose(), [coverTex]);

  useEffect(() => {
    drawCoverFace(coverCanvas, {
      i,
      item,
      durText,
      isNow,
      isHovered,
      flatMode: isH,
      img,
    });
    coverTex.needsUpdate = true;
    invalidate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coverCanvas, coverTex, i, item.title, item.artist, item.kind, item.tracks.length, durText, isNow, isHovered, isH, img, invalidate]);

  const unitPx = isH ? size.height / H_WORLD_H : 1;
  const worldW = isH ? size.width / unitPx : size.width;
  const basePos = isH ? -worldW / 2 + LEFT_PAD_H + i * STEP_H_FLAT : size.height / 2 - TOP_PAD - i * STEP_V;

  const handleOver = (e: ThreeEvent<PointerEvent>) => {
    e.stopPropagation();
    if (!ignorePointer.current && !extractRef.current && !inspectedIdRef.current) p.onHover(i);
  };

  const handleClick = (e: ThreeEvent<MouseEvent>) => {
    e.stopPropagation();
    if (!extractRef.current && !inspectedIdRef.current) p.onClick();
  };

  const edgeColor = isNow ? "#cf4018" : "#bdbcb6";
  const backColor = "#ecebe6";
  const innerColor = "#2f2f2c";

  if (isH) {
    const barMaxW = W - 4;
    const barW = Math.max(0.01, barMaxW * liveFrac);

    return (
      <group
        ref={p.onGroupRef}
        visible={!isSleeveHidden}
        position={[basePos, 0, FLAT_REST_Z]}
        onPointerOver={handleOver}
        onClick={handleClick}
      >
        <group position={[W / 2, 0, 0]}>
          {/* Disc housed inside the hollow cavity, sliding out the open +X right edge */}
          <mesh ref={p.onDiscRef} visible={!isDiscHidden} position={[DISC_BASE_X, 0, 0]} rotation={[Math.PI / 2, 0, 0]} castShadow receiveShadow>
            <cylinderGeometry args={[DISC_R, DISC_R, DISC_THICK, 64]} />
            <meshStandardMaterial map={grooveTex} roughness={0.45} />
          </mesh>
          {/* Front card */}
          <mesh position={[0, 0, (CAVITY + CARD_T) / 2]} castShadow receiveShadow>
            <boxGeometry args={[W, H, CARD_T]} />
            <meshStandardMaterial attach="material-0" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-1" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-2" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-3" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-4" map={coverTex} roughness={0.82} />
            <meshStandardMaterial attach="material-5" color={innerColor} roughness={0.95} />
          </mesh>
          {/* Back card */}
          <mesh position={[0, 0, -(CAVITY + CARD_T) / 2]} castShadow receiveShadow>
            <boxGeometry args={[W, H, CARD_T]} />
            <meshStandardMaterial attach="material-0" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-1" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-2" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-3" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-4" color={innerColor} roughness={0.95} />
            <meshStandardMaterial attach="material-5" color={backColor} roughness={0.88} />
          </mesh>
          {/* Glued top, bottom, and left edges (+X stays open) */}
          <mesh position={[0, H / 2 - WALL_W / 2, 0]} raycast={NO_RAYCAST}>
            <boxGeometry args={[W, WALL_W, CAVITY]} />
            <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.95} />
            <meshStandardMaterial attach="material-1" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-2" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-3" color={innerColor} roughness={0.95} />
            <meshStandardMaterial attach="material-4" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-5" color={edgeColor} roughness={0.9} />
          </mesh>
          <mesh position={[0, -H / 2 + WALL_W / 2, 0]} raycast={NO_RAYCAST}>
            <boxGeometry args={[W, WALL_W, CAVITY]} />
            <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.95} />
            <meshStandardMaterial attach="material-1" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-2" color={innerColor} roughness={0.95} />
            <meshStandardMaterial attach="material-3" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-4" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-5" color={edgeColor} roughness={0.9} />
          </mesh>
          <mesh position={[-W / 2 + WALL_W / 2, 0, 0]} raycast={NO_RAYCAST}>
            <boxGeometry args={[WALL_W, H - WALL_W * 2, CAVITY]} />
            <meshStandardMaterial color={edgeColor} roughness={0.9} />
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

  // Vertical leaning crate mode (two thin cards glued on top/bottom/left, open right +X)
  const hitTop = i === 0 ? 10 : 4;
  const hitBottom = 20;
  const hitH = hitTop + hitBottom;
  const hitCenterY = (hitTop - hitBottom) / 2;
  const progSpan = Math.max(0.01, W * liveFrac);

  return (
    <>
      <group ref={p.onHitRef} position={[0, basePos, 2]}>
        <mesh position={[0, hitCenterY, 0]} onPointerOver={handleOver} onClick={handleClick}>
          <planeGeometry args={[W + HIT_CROSS_PAD, hitH]} />
          <meshBasicMaterial transparent opacity={0} depthWrite={false} />
        </mesh>
      </group>

      <group
        ref={p.onGroupRef}
        visible={!isSleeveHidden}
        position={[0, basePos, 0]}
        rotation={[REST_RX, 0, 0]}
        onPointerOver={handleOver}
        onClick={handleClick}
      >
        <group position={[0, -H / 2, 0]}>
          {/* Disc housed inside the hollow cavity, sliding out the open +X right edge */}
          <mesh ref={p.onDiscRef} visible={!isDiscHidden} position={[DISC_BASE_X, 0, 0]} rotation={[Math.PI / 2, 0, 0]} castShadow receiveShadow>
            <cylinderGeometry args={[DISC_R, DISC_R, DISC_THICK, 64]} />
            <meshStandardMaterial map={grooveTex} roughness={0.45} />
          </mesh>
          <mesh position={[0, 0, (CAVITY + CARD_T) / 2]} castShadow receiveShadow>
            <boxGeometry args={[W, H, CARD_T]} />
            <meshStandardMaterial attach="material-0" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-1" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-2" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-3" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-4" map={coverTex} roughness={0.82} />
            <meshStandardMaterial attach="material-5" color={innerColor} roughness={0.95} />
          </mesh>
          <mesh position={[0, 0, -(CAVITY + CARD_T) / 2]} castShadow receiveShadow>
            <boxGeometry args={[W, H, CARD_T]} />
            <meshStandardMaterial attach="material-0" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-1" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-2" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-3" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-4" color={innerColor} roughness={0.95} />
            <meshStandardMaterial attach="material-5" color={backColor} roughness={0.88} />
          </mesh>
          {/* Glued top, bottom, and left edges (+X stays open) */}
          <mesh position={[0, H / 2 - WALL_W / 2, 0]} raycast={NO_RAYCAST}>
            <boxGeometry args={[W, WALL_W, CAVITY]} />
            <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.95} />
            <meshStandardMaterial attach="material-1" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-2" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-3" color={innerColor} roughness={0.95} />
            <meshStandardMaterial attach="material-4" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-5" color={edgeColor} roughness={0.9} />
          </mesh>
          <mesh position={[0, -H / 2 + WALL_W / 2, 0]} raycast={NO_RAYCAST}>
            <boxGeometry args={[W, WALL_W, CAVITY]} />
            <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.95} />
            <meshStandardMaterial attach="material-1" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-2" color={innerColor} roughness={0.95} />
            <meshStandardMaterial attach="material-3" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-4" color={edgeColor} roughness={0.9} />
            <meshStandardMaterial attach="material-5" color={edgeColor} roughness={0.9} />
          </mesh>
          <mesh position={[-W / 2 + WALL_W / 2, 0, 0]} raycast={NO_RAYCAST}>
            <boxGeometry args={[WALL_W, H - WALL_W * 2, CAVITY]} />
            <meshStandardMaterial color={edgeColor} roughness={0.9} />
          </mesh>

          {isNow && (
            <group position={[0, H / 2 - 1, THICK_V / 2 + 0.2]}>
              <mesh raycast={NO_RAYCAST}>
                <planeGeometry args={[W, 2]} />
                <meshBasicMaterial color="#171716" transparent opacity={0.28} />
              </mesh>
              <mesh position={[-W / 2 + progSpan / 2, 0, 0.1]} raycast={NO_RAYCAST}>
                <planeGeometry args={[progSpan, 2]} />
                <meshBasicMaterial color="#ff4f1f" />
              </mesh>
            </group>
          )}
        </group>
      </group>
    </>
  );
}

function CrateScene(p: {
  open: boolean;
  items: QueueSleeve[];
  idx: number;
  isH: boolean;
  hoverIdx: number | null;
  inspectedId: string | null;
  inspectPhase: InspectPhase;
  hideInspected: boolean;
  quietHideId: string | null;
  paused: boolean;
  activeOnPlatterId: string | null;
  flyingId: string | null;
  hiddenSleeveIds?: string[];
  pendingDrop?: PendingDrop | null;
  scrollRef: React.MutableRefObject<number>;
  wellRef: React.RefObject<HTMLDivElement | null>;
  lastPointerRef: React.MutableRefObject<{ x: number; y: number } | null>;
  arts: Record<string, string>;
  liveFrac: number;
  ignorePointer: React.MutableRefObject<boolean>;
  extractRef: React.MutableRefObject<ExtractState | null>;
  inspectedIdRef: React.MutableRefObject<string | null>;
  originGetterRef?: React.MutableRefObject<OriginGetter | null>;
  grooveTex: THREE.Texture;
  fmt: (s: number) => string;
  onSetHover: (i: number | null) => void;
  onInspectSleeve: (i: number, origin?: InspectOrigin) => void;
  onLaunch?: (i: number, origin: DiscLaunch) => void;
  onDropTargets?: (seq: number, targets: DropTarget[]) => void;
}) {
  const {
    items,
    isH,
    hoverIdx,
    inspectedId,
    inspectPhase,
    hideInspected,
    quietHideId,
    paused,
    activeOnPlatterId,
    flyingId,
    hiddenSleeveIds,
    pendingDrop,
    scrollRef,
    wellRef,
    lastPointerRef,
    ignorePointer,
    extractRef,
    inspectedIdRef,
    originGetterRef,
  } = p;
  const { size, camera, gl, invalidate } = useThree();
  const groupRefs = useRef<(THREE.Group | null)[]>([]);
  const hitGroupRefs = useRef<(THREE.Group | null)[]>([]);
  const discRefs = useRef<(THREE.Mesh | null)[]>([]);
  const bookendRef = useRef<THREE.Group | null>(null);
  const shadowProxyRef = useRef<THREE.Mesh | null>(null);
  const animMap = useRef<SleeveAnimMap>(new Map());
  const prevHiddenRef = useRef<IdSet>(new Set());
  const prevInspectedIdRef = useRef<string | null>(inspectedId);
  const prevPhaseRef = useRef<InspectPhase>(inspectPhase);
  const exitKeepOpenRef = useRef(false);
  const proxyFlightRef = useRef<ProxyFlight | null>(null);
  const raycasterRef = useRef(new THREE.Raycaster());
  const handledDropSeqRef = useRef(0);
  const itemsRef = useRef(items);
  const onLaunchRef = useRef(p.onLaunch);
  const onDropTargetsRef = useRef(p.onDropTargets);
  const onSetHoverRef = useRef(p.onSetHover);
  itemsRef.current = items;
  onLaunchRef.current = p.onLaunch;
  onDropTargetsRef.current = p.onDropTargets;
  onSetHoverRef.current = p.onSetHover;

  const hiddenSet = useMemo(() => new Set(hiddenSleeveIds ?? []), [hiddenSleeveIds]);

  const measureOrigin = useCallback((i: number): InspectOrigin | undefined => {
    const item = itemsRef.current[i];
    const grp = groupRefs.current[i];
    if (!item || !grp) return undefined;
    const rect = gl.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return undefined;

    grp.updateWorldMatrix(true, false);
    camera.updateMatrixWorld();

    if (isH) {
      TMP_ORIGIN_C.set(W / 2, 0, THICK_H / 2).applyMatrix4(grp.matrixWorld).project(camera);
      TMP_ORIGIN_E.set(W, 0, THICK_H / 2).applyMatrix4(grp.matrixWorld).project(camera);
    } else {
      TMP_ORIGIN_C.set(0, -H / 2, THICK_V / 2).applyMatrix4(grp.matrixWorld).project(camera);
      TMP_ORIGIN_E.set(W / 2, -H / 2, THICK_V / 2).applyMatrix4(grp.matrixWorld).project(camera);
    }

    const x = rect.left + (TMP_ORIGIN_C.x * 0.5 + 0.5) * rect.width;
    const y = rect.top + (-TMP_ORIGIN_C.y * 0.5 + 0.5) * rect.height;
    const edgeX = rect.left + (TMP_ORIGIN_E.x * 0.5 + 0.5) * rect.width;
    const sizePx = Math.max(40, Math.abs(edgeX - x) * 2);
    const anim = animMap.current.get(item.id);
    const rotX = isH ? 0 : (anim?.rotX ?? REST_RX);

    // Send crate camera metrics + live occluder boxes so Inspect matches depth & clips behind the stopper
    const unitPx = isH ? size.height / H_WORLD_H : 1;
    const worldW = isH ? size.width / unitPx : size.width;
    const camDistPx = isH
      ? horizontalDist(worldW, H_WORLD_H) * unitPx
      : size.height / 2 / Math.tan((FOV * DEG) / 2);

    const occluders: OccluderBox[] = [];
    let slotX = 0;
    let slotY = 0;
    let slotZ = 0;

    if (isH) {
      const baseX = -worldW / 2 + LEFT_PAD_H + i * STEP_H_FLAT;
      slotX = (anim?.pos ?? baseX) + W / 2 - camera.position.x;
      slotY = -camera.position.y;
      slotZ = anim?.tz ?? FLAT_REST_Z;
      const bk = bookendRef.current;
      if (bk && itemsRef.current.length > 0) {
        occluders.push({
          x: bk.position.x - camera.position.x,
          y: bk.position.y - camera.position.y,
          z: bk.position.z,
          w: BOOKEND_THICK,
          h: H + 8,
          d: FLAT_BOOKEND_H,
          rotX: 0,
        });
      }
    } else {
      const baseY = size.height / 2 - TOP_PAD - i * STEP_V;
      const posY = anim?.pos ?? baseY;
      const tz = anim?.tz ?? 0;
      slotX = -camera.position.x;
      slotY = posY - (H / 2) * Math.cos(rotX) - camera.position.y;
      slotZ = tz - (H / 2) * Math.sin(rotX);

      // Visible sleeves sitting in front of sleeve i (larger index => lower Y => closer to viewer)
      const lastOccIdx = Math.min(itemsRef.current.length - 1, i + 6);
      for (let j = i + 1; j <= lastOccIdx; j++) {
        const gj = groupRefs.current[j];
        const sj = animMap.current.get(itemsRef.current[j].id);
        if (!gj || !gj.visible || !sj) continue;
        occluders.push({
          x: -camera.position.x,
          y: sj.pos - (H / 2) * Math.cos(sj.rotX) - camera.position.y,
          z: sj.tz - (H / 2) * Math.sin(sj.rotX),
          w: W,
          h: H,
          d: THICK_V,
          rotX: sj.rotX,
        });
      }

      // Stopper (bookend) standing directly in front of the last sleeve
      const bk = bookendRef.current;
      if (bk && itemsRef.current.length > 0) {
        occluders.push({
          x: bk.position.x - camera.position.x,
          y: bk.position.y - camera.position.y,
          z: bk.position.z,
          w: W + 4,
          h: BOOKEND_THICK,
          d: BOOKEND_H_V,
          rotX: 0,
        });
      }
    }

    const origin = {
      x,
      y,
      size: sizePx,
      rotX,
      vpX: rect.left + rect.width / 2,
      vpY: rect.top + rect.height / 2,
      camDistPx,
      unitPx,
      slotX,
      slotY,
      slotZ,
      slotW: W,
      occluders,
    };
    return origin;
  }, [gl, camera, isH, size.width, size.height]);

  const pickSleeveAtClient = useCallback((clientX: number, clientY: number, includeHiddenId?: string | null): number | null => {
    const rect = gl.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return null;

    TMP_NDC.set(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1
    );
    camera.updateMatrixWorld();
    raycasterRef.current.setFromCamera(TMP_NDC, camera);

    const targets: { i: number; obj: THREE.Object3D }[] = [];
    for (let i = 0; i < itemsRef.current.length; i++) {
      const g = groupRefs.current[i];
      const item = itemsRef.current[i];
      if (!isH) {
        const h = hitGroupRefs.current[i];
        if (h) targets.push({ i, obj: h });
      }
      if (g && (g.visible || (includeHiddenId && item?.id === includeHiddenId))) {
        targets.push({ i, obj: g });
      }
    }
    if (!targets.length) return null;

    let bestI: number | null = null;
    let bestDist = Infinity;
    for (const t of targets) {
      const wasVisible = t.obj.visible;
      if (!wasVisible) t.obj.visible = true;
      try {
        t.obj.updateWorldMatrix(true, true);
        const hits = raycasterRef.current.intersectObject(t.obj, true);
        if (hits.length && hits[0].distance < bestDist) {
          bestDist = hits[0].distance;
          bestI = t.i;
        }
      } finally {
        if (!wasVisible) t.obj.visible = false;
      }
    }
    return bestI;
  }, [gl, camera, isH]);

  const isPointerOverSlot = useCallback((id: string): boolean => {
    const pt = lastPointerRef.current;
    const well = wellRef.current;
    if (!pt || !well) return false;
    if (isOverInspectChrome(pt.x, pt.y)) return false;
    const elAtPt = document.elementFromPoint(pt.x, pt.y);
    if (!elAtPt || !well.contains(elAtPt)) return false;
    const i = itemsRef.current.findIndex((x) => x.id === id);
    if (i < 0) return false;
    return pickSleeveAtClient(pt.x, pt.y, id) === i;
  }, [lastPointerRef, wellRef, pickSleeveAtClient]);

  // Trigger shadow proxy flight and decide whether to collapse immediately on exit based on live hover
  useEffect(() => {
    const prevPhase = prevPhaseRef.current;
    prevPhaseRef.current = inspectPhase;

    if (inspectPhase === "enter" && prevPhase !== "enter" && inspectedId) {
      exitKeepOpenRef.current = true;
      proxyFlightRef.current = {
        mode: "enter",
        id: inspectedId,
        startMs: performance.now(),
        durationMs: INSPECT_ENTER_MS,
        startRotX: isH ? 0 : (animMap.current.get(inspectedId)?.rotX ?? 0),
      };
    } else if (inspectPhase === "exit" && prevPhase !== "exit" && inspectedId) {
      const keepOpen = isPointerOverSlot(inspectedId);
      exitKeepOpenRef.current = keepOpen;
      if (!keepOpen) {
        ignorePointer.current = false;
        onSetHoverRef.current(null);
      }
      proxyFlightRef.current = {
        mode: "exit",
        id: inspectedId,
        startMs: performance.now(),
        durationMs: INSPECT_EXIT_MS,
        startRotX: isH ? 0 : (animMap.current.get(inspectedId)?.rotX ?? 0),
      };
    } else if (inspectPhase === "idle" || inspectPhase === "closed") {
      proxyFlightRef.current = null;
      if (shadowProxyRef.current) shadowProxyRef.current.visible = false;
      if (inspectPhase === "closed") exitKeepOpenRef.current = false;
    }
  }, [inspectPhase, inspectedId, isH, isPointerOverSlot, ignorePointer]);

  // Reconcile hover right when Inspect closes unless the live cursor is directly over a sleeve
  useEffect(() => {
    const prev = prevInspectedIdRef.current;
    prevInspectedIdRef.current = inspectedId;
    if (!prev || inspectedId) return;

    ignorePointer.current = false;
    const pt = lastPointerRef.current;
    const well = wellRef.current;
    if (!pt || !well) {
      onSetHoverRef.current(null);
      return;
    }
    const elAtPt = document.elementFromPoint(pt.x, pt.y);
    if (!elAtPt || !well.contains(elAtPt)) {
      onSetHoverRef.current(null);
      return;
    }
    const raf = requestAnimationFrame(() => {
      onSetHoverRef.current(pickSleeveAtClient(pt.x, pt.y));
    });
    return () => cancelAnimationFrame(raf);
  }, [inspectedId, wellRef, lastPointerRef, ignorePointer, pickSleeveAtClient]);

  useEffect(() => {
    if (!originGetterRef) return;
    originGetterRef.current = (id: string) => {
      const i = itemsRef.current.findIndex((x) => x.id === id);
      return i >= 0 ? measureOrigin(i) ?? null : null;
    };
    return () => {
      originGetterRef.current = null;
    };
  }, [originGetterRef, measureOrigin]);

  useEffect(() => {
    invalidate();
  }, [
    invalidate,
    p.open,
    items,
    hoverIdx,
    inspectedId,
    inspectPhase,
    hideInspected,
    quietHideId,
    paused,
    hiddenSet,
    activeOnPlatterId,
    flyingId,
    p.idx,
    p.arts,
  ]);

  useEffect(() => {
    if (!isH || !pendingDrop || !pendingDrop.ids.length) return;
    if (handledDropSeqRef.current === pendingDrop.seq) return;
    handledDropSeqRef.current = pendingDrop.seq;

    onSetHoverRef.current(null);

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

    const updateShadowProxy = (slotX: number, slotY: number, slotZ: number, slotRotX: number, showProxy: boolean) => {
      const proxy = shadowProxyRef.current;
      const pf = proxyFlightRef.current;
      if (!proxy) return;
      if (!showProxy || !pf || prefersReducedMotion()) {
        proxy.visible = false;
        return;
      }

      const rect = gl.domElement.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        proxy.visible = false;
        return;
      }

      const ndcX = ((window.innerWidth / 2 - rect.left) / rect.width) * 2 - 1;
      const ndcY = -((window.innerHeight / 2 - rect.top) / rect.height) * 2 + 1;
      const flyZ = isH ? 38 : 110;
      TMP_UNPROJ.set(ndcX, ndcY, 0.5).unproject(camera);
      TMP_DIR.copy(TMP_UNPROJ).sub(camera.position).normalize();
      const hitDist = Math.abs(TMP_DIR.z) > 1e-4 ? (flyZ - camera.position.z) / TMP_DIR.z : 0;
      const centerX = camera.position.x + TMP_DIR.x * hitDist;
      const centerY = camera.position.y + TMP_DIR.y * hitDist;

      const t = Math.max(0, Math.min(1, (performance.now() - pf.startMs) / pf.durationMs));
      const e = pf.mode === "enter" ? easeOutQuart(t) : easeInOutCubic(t);
      const fromX = pf.mode === "enter" ? slotX : centerX;
      const fromY = pf.mode === "enter" ? slotY : centerY;
      const fromZ = pf.mode === "enter" ? slotZ : flyZ;
      const toX = pf.mode === "enter" ? centerX : slotX;
      const toY = pf.mode === "enter" ? centerY : slotY;
      const toZ = pf.mode === "enter" ? flyZ : slotZ;
      const fromRx = pf.mode === "enter" ? pf.startRotX : 0;
      const toRx = pf.mode === "enter" ? 0 : slotRotX;

      proxy.visible = true;
      proxy.position.set(
        fromX + (toX - fromX) * e,
        fromY + (toY - fromY) * e,
        fromZ + (toZ - fromZ) * e
      );
      proxy.rotation.set(fromRx + (toRx - fromRx) * e, 0, 0);
    };

    if (isH) {
      const leftOriginX = -worldW / 2 + LEFT_PAD_H;
      let proxyDriven = false;

      for (let i = 0; i < count; i++) {
        const t = items[i];
        const baseX = leftOriginX + i * STEP_H_FLAT;
        let s = map.get(t.id);
        if (!s) {
          s = { pos: baseX, rotX: 0, tz: FLAT_REST_Z, discPeek: 0 };
          map.set(t.id, s);
        }

        if (prevHidden.has(t.id) && !hiddenSet.has(t.id)) s.tz = FLAT_REST_Z + 16;

        const isInspected = inspectedId === t.id;
        const holdOpenForInspect = isInspected && (inspectPhase !== "exit" || exitKeepOpenRef.current);
        const isSleeveHidden = hiddenSet.has(t.id) || (hideInspected && isInspected) || quietHideId === t.id;

        s.pos += (baseX - s.pos) * k;
        const targetZ = hoverIdx === i || holdOpenForInspect ? FLAT_HOVER_Z : FLAT_REST_Z;
        s.tz += (targetZ - s.tz) * k;

        const clearOfNeighbors = s.tz > FLAT_REST_Z + 8;
        const targetPeek = hoverIdx === i && !isInspected && clearOfNeighbors ? FLAT_DISC_PEEK : 0;
        const peekRate = Math.min(1, dt * (hoverIdx === i ? 12 : 20));
        s.discPeek += (targetPeek - s.discPeek) * peekRate;

        const grp = groupRefs.current[i];
        if (grp) {
          grp.visible = !isSleeveHidden;
          grp.position.set(s.pos, 0, s.tz);
        }
        const dm = discRefs.current[i];
        if (dm) {
          dm.visible = !isSleeveHidden;
          dm.position.set(DISC_BASE_X + s.discPeek, 0, 0);
        }

        if (isInspected && isSleeveHidden && proxyFlightRef.current?.id === t.id) {
          proxyDriven = true;
          updateShadowProxy(s.pos + W / 2, 0, s.tz, 0, true);
        }
      }
      if (!proxyDriven) updateShadowProxy(0, 0, 0, 0, false);

      prevHiddenRef.current = hiddenSet;

      if (bookendRef.current && count > 0) {
        const last = map.get(items[count - 1].id)!;
        const discRight = last.pos + W / 2 + DISC_BASE_X + last.discPeek + DISC_R;
        const targetRearX = Math.max(last.pos + W + BOOKEND_GAP, discRight + 6);
        bookendRef.current.position.x += (targetRearX + BOOKEND_THICK / 2 - bookendRef.current.position.x) * k;
      }
      return;
    }

    // Vertical leaning crate mode (open right +X; disc peeks right once lifted above z=0)
    const origin = size.height / 2 - TOP_PAD;
    const dist = size.height / 2 / Math.tan((FOV * DEG) / 2);
    const maxEdgeX = (size.width / 2) * ((dist - 2) / dist) - 4;
    const maxPeekCanvas = Math.max(0, maxEdgeX - DISC_R - DISC_BASE_X);
    const ex = extractRef.current;
    const exIdx = ex ? items.findIndex((t) => t.id === ex.id) : -1;
    if (ex && exIdx === -1) extractRef.current = null;

    for (let i = 0; i < count; i++) {
      const t = items[i];
      let s = map.get(t.id);
      if (!s) {
        s = { pos: origin - i * STEP_V, rotX: REST_RX, tz: 0, discPeek: 0 };
        map.set(t.id, s);
      }

      const isInspected = inspectedId === t.id;
      const holdOpenForInspect = isInspected && (inspectPhase !== "exit" || exitKeepOpenRef.current);
      const isActiveTarget = (ex && exIdx === i) || hoverIdx === i || holdOpenForInspect;
      const rate = ex && exIdx === i ? Math.min(1, dt * 20) : k;
      const targetRx = isActiveTarget ? 0 : REST_RX;
      const targetTz = isActiveTarget ? 2 : 0;
      s.rotX = Math.max(0, Math.min(REST_RX, s.rotX + (targetRx - s.rotX) * rate));
      s.tz += (targetTz - s.tz) * rate;
    }

    prevHiddenRef.current = hiddenSet;

    let prevPos = 0;
    let prevRot = REST_RX;
    let proxyDriven = false;

    for (let i = 0; i < count; i++) {
      const t = items[i];
      const s = map.get(t.id)!;
      const basePos = origin - i * STEP_V;
      let nextPos = basePos;

      if (i > 0) {
        const sep = minSepV(prevRot, s.rotX);
        nextPos = Math.min(basePos, prevPos - sep);
      }
      s.pos = nextPos;

      const isExtractingThis = ex && exIdx === i;
      const isInspected = inspectedId === t.id;
      const isSleeveHidden = hiddenSet.has(t.id) || (hideInspected && isInspected) || quietHideId === t.id;
      const isDiscHidden = t.id === flyingId || t.id === activeOnPlatterId || isSleeveHidden;
      const liftedClear = s.rotX < 0.25 && s.tz > 1.0;

      const targetPeek = liftedClear
        ? isExtractingThis
          ? Math.min(28, maxPeekCanvas)
          : hoverIdx === i && !isInspected
            ? Math.min(FLAT_DISC_PEEK, maxPeekCanvas)
            : 0
        : 0;
      const peekRate = Math.min(1, dt * (isExtractingThis ? 20 : targetPeek > s.discPeek ? 12 : 24));
      const hardCap = s.rotX > 0.16 ? 14 : maxPeekCanvas;
      s.discPeek = Math.min(hardCap, s.discPeek + (targetPeek - s.discPeek) * peekRate);

      const grp = groupRefs.current[i];
      if (grp) {
        grp.visible = !isSleeveHidden;
        grp.position.set(0, s.pos, s.tz);
        grp.rotation.set(s.rotX, 0, 0);
      }
      const hit = hitGroupRefs.current[i];
      if (hit) hit.position.y = s.pos;
      const dm = discRefs.current[i];
      if (dm) {
        dm.visible = !isDiscHidden;
        dm.position.set(DISC_BASE_X + s.discPeek, 0, 0);
      }

      if (isInspected && isSleeveHidden && proxyFlightRef.current?.id === t.id) {
        proxyDriven = true;
        const slotCenterY = s.pos - (H / 2) * Math.cos(s.rotX);
        const slotCenterZ = s.tz - (H / 2) * Math.sin(s.rotX);
        updateShadowProxy(0, slotCenterY, slotCenterZ, s.rotX, true);
      }

      prevPos = nextPos;
      prevRot = s.rotX;
    }
    if (!proxyDriven) updateShadowProxy(0, 0, 0, 0, false);

    if (bookendRef.current && count > 0) {
      const last = map.get(items[count - 1].id)!;
      const openFrac = (REST_RX - last.rotX) / REST_RX;
      const bGap = BOOKEND_GAP + (GAP - BOOKEND_GAP) * openFrac;
      const lastExtent = H * Math.cos(last.rotX) + (THICK_V / 2) * Math.sin(last.rotX);
      const rearY = last.pos - lastExtent - bGap;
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
        TMP_SLOT_R.set(W / 2, -H / 2, THICK_V / 2).applyMatrix4(grp.matrixWorld).project(camera);
        dm.getWorldPosition(TMP_DISC).project(camera);
        TMP_EDGE.set(DISC_R, 0, 0).applyMatrix4(dm.matrixWorld).project(camera);

        const rect = gl.domElement.getBoundingClientRect();
        const slotTopY = rect.top + (-TMP_SLOT.y * 0.5 + 0.5) * rect.height;
        const slotRightX = rect.left + (TMP_SLOT_R.x * 0.5 + 0.5) * rect.width;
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
          slotRightX,
        });
      }
    }
  });

  return (
    <>
      <BinCrate count={items.length} isH={isH} bookendRef={bookendRef} />
      {/* Invisible shadow-casting proxy synced to Inspect enter/exit so real crate shadows never pop */}
      <mesh ref={shadowProxyRef} visible={false} castShadow raycast={NO_RAYCAST}>
        <boxGeometry args={[W, H, isH ? THICK_H : THICK_V]} />
        <meshBasicMaterial colorWrite={false} depthWrite={false} />
      </mesh>
      {items.map((item, i) => {
        const isSleeveHidden = hiddenSet.has(item.id) || (hideInspected && inspectedId === item.id) || quietHideId === item.id;
        const isDiscHidden = isSleeveHidden || (!isH && (item.id === flyingId || item.id === activeOnPlatterId));
        return (
          <Sleeve3D
            key={item.id}
            i={i}
            item={item}
            isH={isH}
            isNow={i === p.idx}
            isHovered={hoverIdx === i}
            isSleeveHidden={isSleeveHidden}
            isDiscHidden={isDiscHidden}
            ignorePointer={p.ignorePointer}
            extractRef={extractRef}
            inspectedIdRef={inspectedIdRef}
            liveFrac={p.liveFrac}
            durText={item.duration ? p.fmt(item.duration) : "--:--"}
            art={p.arts[item.artKey] ?? null}
            grooveTex={p.grooveTex}
            onGroupRef={(el) => { groupRefs.current[i] = el; }}
            onHitRef={(el) => { hitGroupRefs.current[i] = el; }}
            onDiscRef={(el) => { discRefs.current[i] = el; }}
            onHover={(idxHover) => p.onSetHover(idxHover)}
            onClick={() => p.onInspectSleeve(i, measureOrigin(i))}
          />
        );
      })}
    </>
  );
}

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
    inspectedId = null,
    inspectPhase = "closed",
    hideInspected = true,
    quietHideId = null,
    paused = false,
    fmt,
  } = p;

  const isH = orientation === "horizontal";

  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const wellRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef(0);
  const lenRef = useRef(items.length);
  const ignorePointer = useRef(false);
  const extractRef = useRef<ExtractState | null>(null);
  const inspectedIdRef = useRef<string | null>(inspectedId);
  const lastMouse = useRef<{ x: number; y: number } | null>(null);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const wheelAccum = useRef(0);
  const handledExtractSeq = useRef(0);
  const grooveTex = useMemo(makeGrooveTex, []);

  lenRef.current = items.length;
  inspectedIdRef.current = inspectedId;
  const safeHover = hoverIdx !== null && hoverIdx < items.length ? hoverIdx : null;

  useEffect(() => () => grooveTex.dispose(), [grooveTex]);

  // Keep live pointer coordinates while open/inspecting so closing Inspect checks real hover cleanly
  useEffect(() => {
    if (!open && !inspectedId) return;
    const onMove = (e: PointerEvent) => {
      lastPointerRef.current = { x: e.clientX, y: e.clientY };
    };
    const onLeave = () => {
      lastPointerRef.current = null;
    };
    window.addEventListener("pointermove", onMove, { passive: true });
    document.addEventListener("pointerleave", onLeave);
    window.addEventListener("blur", onLeave);
    return () => {
      window.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerleave", onLeave);
      window.removeEventListener("blur", onLeave);
    };
  }, [open, inspectedId]);

  useEffect(() => {
    if (!inspectedId) {
      wheelAccum.current = 0;
      lastMouse.current = null;
    }
  }, [inspectedId]);

  // Allow Play action inside Inspect view to trigger the crate-to-platter disc flight
  useEffect(() => {
    if (isH || !p.extractReq || handledExtractSeq.current === p.extractReq.seq) return;
    handledExtractSeq.current = p.extractReq.seq;
    const targetIdx = items.findIndex((x) => x.id === p.extractReq!.id);
    if (targetIdx < 0) return;
    if (!p.onLaunch || !open || prefersReducedMotion()) {
      p.onJump?.(targetIdx);
      return;
    }
    setHoverIdx(targetIdx);
    extractRef.current = { id: p.extractReq.id, elapsed: 0, fired: false };
  }, [isH, p.extractReq, items, open, p.onLaunch, p.onJump]);

  useEffect(() => {
    const el = wellRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!lenRef.current || extractRef.current || inspectedIdRef.current) return;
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

  useEffect(() => {
    if (inspectedIdRef.current) return;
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
      const contentSpan = TOP_PAD + Math.max(0, items.length - 1) * STEP_V + REST_DEPTH_Y + BOOKEND_GAP + BOOKEND_THICK + 40;
      const maxScroll = Math.max(0, contentSpan - viewSpan);
      if (scrollRef.current > maxScroll) scrollRef.current = maxScroll;
      return;
    }

    const contentSpan = TOP_PAD + Math.max(0, items.length - 1) * STEP_V + H + GAP + BOOKEND_GAP + BOOKEND_THICK + 28;
    const maxScroll = Math.max(0, contentSpan - viewSpan);
    const slotStart = safeHover === 0 ? 0 : Math.max(0, TOP_PAD + safeHover * STEP_V - 22);
    const slotEnd = TOP_PAD + safeHover * STEP_V + H + GAP + BOOKEND_GAP + BOOKEND_THICK + 20;
    let next = scrollRef.current;
    if (slotStart < next) next = slotStart;
    else if (slotEnd > next + viewSpan) next = slotEnd - viewSpan;
    scrollRef.current = Math.max(0, Math.min(maxScroll, next));
  }, [safeHover, items.length, isH]);

  const handleWellPointerMove = (e: React.PointerEvent) => {
    lastPointerRef.current = { x: e.clientX, y: e.clientY };
    if (isH || inspectedIdRef.current) return;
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
        className={"bin-well" + (safeHover !== null && !inspectedId ? " hovering" : "")}
        onPointerMove={handleWellPointerMove}
        onMouseLeave={() => {
          ignorePointer.current = false;
          lastMouse.current = null;
          wheelAccum.current = 0;
          if (!extractRef.current && !inspectedIdRef.current) setHoverIdx(null);
        }}
      >
        {showCanvas && (
          <Canvas
            flat
            shadows="percentage"
            dpr={[1, 2]}
            frameloop={open && !paused ? "always" : "demand"}
            camera={{ fov: isH ? 3 : FOV, near: 10, far: 12000 }}
            onPointerMissed={() => {
              if (!extractRef.current && !inspectedIdRef.current) setHoverIdx(null);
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
              inspectedIdRef={inspectedIdRef}
              onClear={() => setHoverIdx(null)}
            />
            <ambientLight intensity={1.45} />
            <CrateScene
              open={open}
              items={items}
              idx={idx}
              isH={isH}
              hoverIdx={safeHover}
              inspectedId={inspectedId}
              inspectPhase={inspectPhase}
              hideInspected={hideInspected}
              quietHideId={quietHideId}
              paused={paused}
              activeOnPlatterId={p.activeOnPlatterId ?? null}
              flyingId={p.flyingId ?? null}
              hiddenSleeveIds={p.hiddenSleeveIds}
              pendingDrop={p.pendingDrop}
              scrollRef={scrollRef}
              wellRef={wellRef}
              lastPointerRef={lastPointerRef}
              arts={arts}
              liveFrac={liveFrac}
              ignorePointer={ignorePointer}
              extractRef={extractRef}
              inspectedIdRef={inspectedIdRef}
              originGetterRef={p.originGetterRef}
              grooveTex={grooveTex}
              fmt={fmt}
              onSetHover={setHoverIdx}
              onInspectSleeve={(i, origin) => p.onInspect?.(i, origin)}
              onLaunch={p.onLaunch}
              onDropTargets={p.onDropTargets}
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
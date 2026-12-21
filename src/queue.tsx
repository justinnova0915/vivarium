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

type RepeatMode = "off" | "all" | "one";

type SleeveAnim = {
  y: number;
  rx: number;
  tz: number;
  discPeek: number;
};

type SleeveAnimMap = Map<string, SleeveAnim>;
type ExtractState = { id: string; elapsed: number; fired: boolean };

type Props = {
  open: boolean;
  queue: QueueTrack[];
  idx: number;
  arts: Record<string, string>;
  repeat: RepeatMode;
  liveFrac: number;
  activeOnPlatterId?: string | null;
  flyingId?: string | null;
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
const HIT_W = W + 24;                             // full interior width of the bin well
const THICK = 14;                                 // slim vinyl sleeve thickness
const STEP_Y = 24;                                // vertical spacing between upright sleeve spines
const GAP = 8;                                    // breathing room under the expanded sleeve
const PUSH_Y = H + GAP + THICK / 2 - STEP_Y;      // full downward push = 247px
const TOP_PAD = 28;
const FOV = 28;
const DEG = Math.PI / 180;
const DISC_R = W * 0.45;
const WHEEL_STEP = 45;                            // wheel delta per sleeve step

// physical bin enclosure dimensions
const BACK_CLEAR = 18;                            // clears hovered sleeve 0 vinyl peek (+15px) by 3px
const RAIL_H = 3;                                 // twin floor guide rails height
const FLOOR_Z = H + RAIL_H;                       // floor surface sits 3px below sleeve bottoms
const RAIL_X = 74;                                // horizontal offset of twin guide tracks
const BOOKEND_THICK = 14;                         // sliding graphite follower clamp thickness
const BOOKEND_GAP = 4;                            // resting gap between last sleeve and clamp
const BOOKEND_H = H - 8;                          // clamp top recessed 8px below the rim

const Z_PLANE = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
const TMP_PT = new THREE.Vector3();
const TMP_SLOT = new THREE.Vector3();
const TMP_DISC = new THREE.Vector3();
const TMP_EDGE = new THREE.Vector3();
const NO_RAYCAST = () => null;

const frontExtent = (rx: number) => H * Math.cos(rx) + (THICK / 2) * Math.sin(rx);
const backExtent = (rx: number) => (THICK / 2) * Math.sin(rx);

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

/* ---------- repeating 24px slot texture for the recessed bin floor ---------- */
function makeFloorTex() {
  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 48; // 2x vertical backing for one 24px STEP_Y slot
  const g = c.getContext("2d")!;
  g.fillStyle = "#b4b3ad";
  g.fillRect(0, 0, 256, 48);

  g.fillStyle = "rgba(23,23,22,0.14)";
  g.fillRect(0, 0, 256, 1.5);
  g.fillStyle = "rgba(255,255,255,0.2)";
  g.fillRect(0, 1.5, 256, 1);

  g.fillStyle = "rgba(23,23,22,0.34)";
  g.fillRect(0, 0, 10, 2);
  g.fillRect(246, 0, 10, 2);

  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = THREE.ClampToEdgeWrapping;
  t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  return t;
}

/* ---------- repeating 24px vertical slot grooves for inner bin walls ---------- */
function makeWallSlotTex() {
  const c = document.createElement("canvas");
  c.width = 128;
  c.height = 48; // 2x vertical backing for one 24px STEP_Y slot
  const g = c.getContext("2d")!;
  g.fillStyle = "#bfbeb8";
  g.fillRect(0, 0, 128, 48);

  g.fillStyle = "rgba(23,23,22,0.18)";
  g.fillRect(0, 0, 128, 1.5);
  g.fillStyle = "rgba(255,255,255,0.22)";
  g.fillRect(0, 1.5, 128, 1);

  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = THREE.ClampToEdgeWrapping;
  t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  return t;
}

function trimText(g: CanvasRenderingContext2D, text: string, maxW: number) {
  if (g.measureText(text).width <= maxW) return text;
  let s = text;
  while (s.length > 1 && g.measureText(s + "…").width > maxW) s = s.slice(0, -1);
  return s + "…";
}

/* ---------- top-edge spine texture (what you see looking straight down) ---------- */
function drawTopEdge(
  c: HTMLCanvasElement,
  p: { i: number; title: string; durText: string; isNow: boolean; isHovered: boolean }
) {
  const S = 3;
  if (c.width !== W * S || c.height !== THICK * S) {
    c.width = W * S;
    c.height = THICK * S;
  }
  const g = c.getContext("2d")!;
  g.setTransform(S, 0, 0, S, 0, 0);

  g.fillStyle = p.isNow ? "#ff4f1f" : "#ecebe6";
  g.fillRect(0, 0, W, THICK);

  g.fillStyle = "#262624";
  g.fillRect(4, 1.5, W - 8, 1.5);

  g.strokeStyle = p.isHovered ? "#171716" : "rgba(23,23,22,0.28)";
  g.lineWidth = 0.75;
  g.strokeRect(0.375, 0.375, W - 0.75, THICK - 0.75);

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

/* ---------- full square cover art texture (revealed when tipped flat on hover) ---------- */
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

  g.fillStyle = "#d6d5d0";
  g.fillRect(0, 0, W, H);

  if (p.img && p.img.naturalWidth > 0) {
    const ir = p.img.naturalWidth / p.img.naturalHeight;
    let sx = 0, sy = 0, sw = p.img.naturalWidth, sh = p.img.naturalHeight;
    if (ir > 1) {
      sw = p.img.naturalHeight;
      sx = (p.img.naturalWidth - sw) / 2;
    } else {
      sh = p.img.naturalWidth;
      sy = (p.img.naturalHeight - sh) / 2;
    }
    g.drawImage(p.img, sx, sy, sw, sh, 0, 0, W, H);
  } else {
    g.fillStyle = "rgba(23,23,22,0.16)";
    g.font = "700 58px 'Helvetica Neue', Helvetica, Arial, sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText(p.title.slice(0, 2).toUpperCase(), W / 2, H / 2);
  }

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

/* ---------- 1 Three.js unit === 1 CSS pixel at z = 0 ---------- */
function CameraRig({ scrollY }: { scrollY: React.MutableRefObject<number> }) {
  const { camera, size } = useThree();
  useFrame(() => {
    const cam = camera as THREE.PerspectiveCamera;
    if (cam.fov !== FOV) {
      cam.fov = FOV;
      cam.updateProjectionMatrix();
    }
    const dist = size.height / 2 / Math.tan((FOV * DEG) / 2);
    cam.position.x = 0;
    cam.position.y += (-scrollY.current - cam.position.y) * 0.22;
    cam.position.z = dist;
    cam.lookAt(0, cam.position.y, 0);
  });
  return null;
}

/* ---------- machined physical record bin & sliding follower clamp ---------- */
function BinCrate({
  count,
  bookendRef,
}: {
  count: number;
  bookendRef: React.MutableRefObject<THREE.Group | null>;
}) {
  const { size } = useThree();

  const baseFloorTex = useMemo(makeFloorTex, []);
  const baseWallTex = useMemo(makeWallSlotTex, []);

  useEffect(() => () => {
    baseFloorTex.dispose();
    baseWallTex.dispose();
  }, [baseFloorTex, baseWallTex]);

  const minVisibleSlots = Math.ceil((size.height + 240) / STEP_Y);
  const slotCount = Math.max(48, count + 24, minVisibleSlots);
  const slotLen = slotCount * STEP_Y;

  useEffect(() => {
    baseFloorTex.repeat.set(1, slotCount);
    baseWallTex.repeat.set(1, slotCount);
    baseFloorTex.needsUpdate = true;
    baseWallTex.needsUpdate = true;
  }, [baseFloorTex, baseWallTex, slotCount]);

  const topOriginY = size.height / 2 - TOP_PAD;
  const backInnerY = topOriginY + BACK_CLEAR;
  const backTopY = size.height / 2;
  const backThick = Math.max(8, backTopY - backInnerY);

  const innerHalfW = W / 2 + 4;
  const innerW = innerHalfW * 2;
  const wallThick = Math.max(8, size.width / 2 - innerHalfW);

  const slotTopY = topOriginY + STEP_Y / 2;
  const binBottomY = slotTopY - slotLen;
  const fullLen = backTopY - binBottomY;
  const fullCenterY = (backTopY + binBottomY) / 2;
  const slotCenterY = slotTopY - slotLen / 2;

  const lastBaseY = topOriginY - Math.max(0, count - 1) * STEP_Y;
  const restRearY = lastBaseY - THICK / 2 - BOOKEND_GAP;

  const rimColor = "#d4d3cd";
  const innerColor = "#c2c1bb";
  const railColor = "#9e9d97";
  const channelColor = "#5c5b56";

  return (
    <group>
      {/* solid recessed base floor under the slotted plate */}
      <mesh position={[0, fullCenterY, -FLOOR_Z - 1]} receiveShadow raycast={NO_RAYCAST}>
        <boxGeometry args={[innerW + wallThick * 2, fullLen, 2]} />
        <meshStandardMaterial color="#aeada7" roughness={0.92} />
      </mesh>

      {/* slotted index mat aligned dead-center with every 24px sleeve slot */}
      <mesh position={[0, slotCenterY, -FLOOR_Z + 0.08]} receiveShadow raycast={NO_RAYCAST}>
        <planeGeometry args={[innerW, slotLen]} />
        <meshStandardMaterial map={baseFloorTex} roughness={0.92} />
      </mesh>

      {/* twin longitudinal anodized guide rails */}
      {[-RAIL_X, RAIL_X].map((rx) => (
        <group key={rx} position={[rx, fullCenterY, -FLOOR_Z + RAIL_H / 2]}>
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

      {/* left outer bin wall */}
      <mesh
        position={[-(innerHalfW + wallThick / 2), fullCenterY, -FLOOR_Z / 2]}
        castShadow
        receiveShadow
        raycast={NO_RAYCAST}
      >
        <boxGeometry args={[wallThick, fullLen, FLOOR_Z]} />
        <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-1" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-2" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-3" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-4" color={rimColor} roughness={0.8} />
        <meshStandardMaterial attach="material-5" color={innerColor} roughness={0.9} />
      </mesh>

      {/* right outer bin wall */}
      <mesh
        position={[innerHalfW + wallThick / 2, fullCenterY, -FLOOR_Z / 2]}
        castShadow
        receiveShadow
        raycast={NO_RAYCAST}
      >
        <boxGeometry args={[wallThick, fullLen, FLOOR_Z]} />
        <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-1" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-2" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-3" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-4" color={rimColor} roughness={0.8} />
        <meshStandardMaterial attach="material-5" color={innerColor} roughness={0.9} />
      </mesh>

      {/* inner slotted wall liners aligned to the 24px slot grid */}
      <mesh
        position={[-innerHalfW + 0.15, slotCenterY, -FLOOR_Z / 2]}
        rotation={[0, Math.PI / 2, 0]}
        receiveShadow
        raycast={NO_RAYCAST}
      >
        <planeGeometry args={[FLOOR_Z, slotLen]} />
        <meshStandardMaterial map={baseWallTex} roughness={0.9} />
      </mesh>
      <mesh
        position={[innerHalfW - 0.15, slotCenterY, -FLOOR_Z / 2]}
        rotation={[0, -Math.PI / 2, 0]}
        receiveShadow
        raycast={NO_RAYCAST}
      >
        <planeGeometry args={[FLOOR_Z, slotLen]} />
        <meshStandardMaterial map={baseWallTex} roughness={0.9} />
      </mesh>

      {/* back rim wall behind sleeve 01 */}
      <mesh
        position={[0, backInnerY + backThick / 2, -FLOOR_Z / 2]}
        castShadow
        receiveShadow
        raycast={NO_RAYCAST}
      >
        <boxGeometry args={[innerW + wallThick * 2, backThick, FLOOR_Z]} />
        <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-1" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-2" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-3" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-4" color={rimColor} roughness={0.8} />
        <meshStandardMaterial attach="material-5" color={innerColor} roughness={0.9} />
      </mesh>

      {/* crisp dark rim hairline separating outer bezel from recessed opening */}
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

      {/* closing wall at the far end of the bin */}
      <mesh
        position={[0, binBottomY - wallThick / 2, -FLOOR_Z / 2]}
        castShadow
        receiveShadow
        raycast={NO_RAYCAST}
      >
        <boxGeometry args={[innerW + wallThick * 2, wallThick, FLOOR_Z]} />
        <meshStandardMaterial attach="material-0" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-1" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-2" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-3" color={innerColor} roughness={0.88} />
        <meshStandardMaterial attach="material-4" color={rimColor} roughness={0.8} />
        <meshStandardMaterial attach="material-5" color={innerColor} roughness={0.9} />
      </mesh>

      {/* sliding dark-graphite bookend clamp seated on the twin floor rails */}
      <group
        ref={(el) => {
          bookendRef.current = el;
        }}
        position={[0, restRearY - BOOKEND_THICK / 2, -H + BOOKEND_H / 2]}
      >
        <mesh castShadow receiveShadow raycast={NO_RAYCAST}>
          <boxGeometry args={[innerW - 4, BOOKEND_THICK, BOOKEND_H]} />
          <meshStandardMaterial attach="material-0" color="#2d2d2a" roughness={0.78} />
          <meshStandardMaterial attach="material-1" color="#2d2d2a" roughness={0.78} />
          <meshStandardMaterial attach="material-2" color="#232321" roughness={0.92} />
          <meshStandardMaterial attach="material-3" color="#2e2e2b" roughness={0.75} />
          <meshStandardMaterial attach="material-4" color="#3e3e3b" roughness={0.72} />
          <meshStandardMaterial attach="material-5" color="#262624" roughness={0.88} />
        </mesh>

        <mesh position={[0, 0, BOOKEND_H / 2 + 0.12]} raycast={NO_RAYCAST}>
          <planeGeometry args={[innerW - 6, 1]} />
          <meshBasicMaterial color="#ffffff" transparent opacity={0.14} />
        </mesh>

        <mesh position={[0, 0, BOOKEND_H / 2 + 0.18]} raycast={NO_RAYCAST}>
          <planeGeometry args={[72, 4]} />
          <meshBasicMaterial color="#1f1f1d" />
        </mesh>

        {[-RAIL_X, RAIL_X].map((rx) => (
          <mesh key={rx} position={[rx, -BOOKEND_THICK / 2 - 0.15, BOOKEND_H / 2 - 18]} raycast={NO_RAYCAST}>
            <planeGeometry args={[6, 20]} />
            <meshBasicMaterial color="#1f1f1d" />
          </mesh>
        ))}
      </group>
    </group>
  );
}

/* ---------- collapses hover when pointer leaves the stack bounds (ignores 8px seam) ---------- */
function HoverCatch(p: {
  count: number;
  hoverIdx: number | null;
  ignorePointer: React.MutableRefObject<boolean>;
  extractRef: React.MutableRefObject<ExtractState | null>;
  onClear: () => void;
}) {
  const { size } = useThree();
  const stackTopY = size.height / 2 - TOP_PAD + 15;
  const openExtra = p.hoverIdx !== null ? PUSH_Y : 0;
  const stackBottomY = size.height / 2 - TOP_PAD - Math.max(0, p.count - 1) * STEP_Y - openExtra - 28;

  return (
    <mesh
      position={[0, 0, -300]}
      onPointerMove={(e) => {
        if (p.ignorePointer.current || p.extractRef.current || p.hoverIdx === null) return;
        if (!e.ray.intersectPlane(Z_PLANE, TMP_PT)) return;
        const inX = Math.abs(TMP_PT.x) <= HIT_W / 2;
        const inY = TMP_PT.y <= stackTopY && TMP_PT.y >= stackBottomY;
        if (!inX || !inY) p.onClear();
      }}
    >
      <planeGeometry args={[4000, 4000]} />
      <meshBasicMaterial transparent opacity={0} depthWrite={false} />
    </mesh>
  );
}

/* ---------- single upright 3D vinyl sleeve mesh (animated synchronously by CrateScene) ---------- */
function Sleeve3D(p: {
  i: number;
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
  const { i, isNow, isHovered, ignorePointer, extractRef, liveFrac, title, artist, durText, art, grooveTex } = p;
  const { size } = useThree();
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
      if (!dead) setImg(el);
    };
    el.src = art;
    return () => {
      dead = true;
    };
  }, [art]);

  const topCanvas = useMemo(() => document.createElement("canvas"), []);
  const coverCanvas = useMemo(() => document.createElement("canvas"), []);
  const topTex = useMemo(() => {
    const t = new THREE.CanvasTexture(topCanvas);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    return t;
  }, [topCanvas]);
  const coverTex = useMemo(() => {
    const t = new THREE.CanvasTexture(coverCanvas);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    return t;
  }, [coverCanvas]);

  useEffect(() => () => {
    topTex.dispose();
    coverTex.dispose();
  }, [topTex, coverTex]);

  useEffect(() => {
    drawTopEdge(topCanvas, { i, title, durText, isNow, isHovered });
    topTex.needsUpdate = true;
  }, [topCanvas, topTex, i, title, durText, isNow, isHovered]);

  useEffect(() => {
    drawCoverFace(coverCanvas, { title, artist, isNow, img });
    coverTex.needsUpdate = true;
  }, [coverCanvas, coverTex, title, artist, isNow, img]);

  const baseY = size.height / 2 - TOP_PAD - i * STEP_Y;

  const handleOver = (e: ThreeEvent<PointerEvent>) => {
    e.stopPropagation();
    if (!ignorePointer.current && !extractRef.current) p.onHover(i);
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
    if (!isNow && e.face?.materialIndex === 2 && local.x > W / 2 - 22) {
      p.onRemove();
      return;
    }
    p.onClick();
  };

  const hitTop = i === 0 ? 15 : 7;
  const hitH = hitTop + 17;
  const hitCenterY = (hitTop - 17) / 2;

  const sideColor = isNow ? "#cf4018" : "#bdbcb6";
  const progW = Math.max(0.01, W * liveFrac);

  return (
    <>
      <group ref={p.onHitRef} position={[0, baseY, 1]}>
        <mesh position={[0, hitCenterY, 0]} onPointerOver={handleOver} onClick={handleSlotClick}>
          <planeGeometry args={[HIT_W, hitH]} />
          <meshBasicMaterial transparent opacity={0} depthWrite={false} />
        </mesh>
      </group>

      <group
        ref={p.onGroupRef}
        position={[0, baseY, 0]}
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
          <boxGeometry args={[W, H, THICK]} />
          <meshStandardMaterial attach="material-0" color={sideColor} roughness={0.9} />
          <meshStandardMaterial attach="material-1" color={sideColor} roughness={0.9} />
          <meshStandardMaterial attach="material-2" map={topTex} roughness={0.85} />
          <meshStandardMaterial attach="material-3" color={sideColor} roughness={0.9} />
          <meshStandardMaterial attach="material-4" map={coverTex} roughness={0.82} />
          <meshStandardMaterial attach="material-5" color="#d2d1cc" roughness={0.9} />
        </mesh>

        {isNow && (
          <group position={[0, 0.3, THICK / 2 - 1.5]} rotation={[-Math.PI / 2, 0, 0]}>
            <mesh>
              <planeGeometry args={[W, 2]} />
              <meshBasicMaterial color="#171716" transparent opacity={0.2} />
            </mesh>
            <mesh position={[-W / 2 + progW / 2, 0, 0.2]}>
              <planeGeometry args={[progW, 2]} />
              <meshBasicMaterial color="#171716" />
            </mesh>
          </group>
        )}
      </group>
    </>
  );
}

/* ---------- single synchronized animation controller for sleeves + bookend clamp + launch projection ---------- */
function CrateScene(p: {
  queue: QueueTrack[];
  idx: number;
  hoverIdx: number | null;
  activeOnPlatterId: string | null;
  flyingId: string | null;
  arts: Record<string, string>;
  liveFrac: number;
  ignorePointer: React.MutableRefObject<boolean>;
  extractRef: React.MutableRefObject<ExtractState | null>;
  grooveTex: THREE.Texture;
  info: (t: QueueTrack) => { title: string; artist: string };
  fmt: (s: number) => string;
  onHover: (i: number) => void;
  onRequestSelect: (i: number) => void;
  onLaunch?: (i: number, origin: DiscLaunch) => void;
  onRemove: (i: number) => void;
}) {
  const { queue, idx, hoverIdx, activeOnPlatterId, flyingId, extractRef } = p;
  const { size, camera, gl } = useThree();
  const groupRefs = useRef<(THREE.Group | null)[]>([]);
  const hitGroupRefs = useRef<(THREE.Group | null)[]>([]);
  const discRefs = useRef<(THREE.Mesh | null)[]>([]);
  const bookendRef = useRef<THREE.Group | null>(null);
  const animMap = useRef<SleeveAnimMap>(new Map());
  const onLaunchRef = useRef(p.onLaunch);
  onLaunchRef.current = p.onLaunch;

  useFrame((_, dtRaw) => {
    const dt = Math.min(dtRaw, 0.05);
    const k = Math.min(1, dt * 13);
    const topOriginY = size.height / 2 - TOP_PAD;
    const count = queue.length;
    const map = animMap.current;
    const ex = extractRef.current;
    const exIdx = ex ? queue.findIndex((t) => t.id === ex.id) : -1;
    if (ex && exIdx === -1) extractRef.current = null;

    if (map.size > count + 8) {
      const liveIds = new Set(queue.map((t) => t.id));
      for (const id of map.keys()) {
        if (!liveIds.has(id)) map.delete(id);
      }
    }

    // 1. Advance angle & Z offset for each sleeve first
    for (let i = 0; i < count; i++) {
      const t = queue[i];
      let s = map.get(t.id);
      if (!s) {
        s = {
          y: topOriginY - i * STEP_Y,
          rx: Math.PI / 2,
          tz: 0,
          discPeek: -2,
        };
        map.set(t.id, s);
      }
      const isActiveTarget = ex && exIdx === i ? true : hoverIdx === i;
      const rate = ex && exIdx === i ? Math.min(1, dt * 20) : k;
      const targetRx = isActiveTarget ? 0 : Math.PI / 2;
      const targetTz = isActiveTarget ? 2 : 0;
      s.rx = Math.max(0, Math.min(Math.PI / 2, s.rx + (targetRx - s.rx) * rate));
      s.tz += (targetTz - s.tz) * rate;
    }

    // 2. Derive every sleeve's Y sequentially from exact instantaneous extents (zero clipping at any angle)
    let prevY = 0;
    let prevRx = Math.PI / 2;

    for (let i = 0; i < count; i++) {
      const t = queue[i];
      const s = map.get(t.id)!;
      const baseY = topOriginY - i * STEP_Y;
      let yPos = baseY;

      if (i > 0) {
        const minSep = Math.max(STEP_Y, frontExtent(prevRx) + backExtent(s.rx) + GAP);
        yPos = Math.min(baseY, prevY - minSep);
      }
      s.y = yPos;

      const isExtractingThis = ex && exIdx === i;
      const isHidden = t.id === flyingId || t.id === activeOnPlatterId;
      const targetPeek = isExtractingThis ? 15 : hoverIdx === i ? 15 : -2;
      let safePeek = targetPeek;
      if (i > 0) {
        const prevFrontY = prevY - frontExtent(prevRx);
        const maxPeek = prevFrontY - s.y - 2;
        if (safePeek > maxPeek) safePeek = Math.max(-2, maxPeek);
      }
      const peekRate = isExtractingThis ? Math.min(1, dt * 20) : k;
      s.discPeek += (safePeek - s.discPeek) * peekRate;

      const grp = groupRefs.current[i];
      if (grp) {
        grp.position.y = s.y;
        grp.position.z = s.tz;
        grp.rotation.x = s.rx;
      }
      const hit = hitGroupRefs.current[i];
      if (hit) hit.position.y = s.y;
      const dm = discRefs.current[i];
      if (dm) {
        dm.visible = !isHidden;
        dm.position.y = -DISC_R + s.discPeek;
      }

      prevY = yPos;
      prevRx = s.rx;
    }

    // 3. Keep the sliding bookend clamp strictly clear of the last sleeve's instantaneous front edge
    if (bookendRef.current && count > 0) {
      const last = map.get(queue[count - 1].id)!;
      const openFrac = Math.cos(last.rx);
      const bGap = BOOKEND_GAP + (GAP - BOOKEND_GAP) * openFrac;
      const rearY = last.y - frontExtent(last.rx) - bGap;
      bookendRef.current.position.y = rearY - BOOKEND_THICK / 2;
    }

    // 4. Once the clicked sleeve opens flat and peeks cleanly, project the disc & hand off to the flying overlay
    if (ex && !ex.fired && exIdx >= 0) {
      ex.elapsed += dt;
      const t = queue[exIdx];
      const s = map.get(t.id)!;
      const grp = groupRefs.current[exIdx];
      const dm = discRefs.current[exIdx];

      if (grp && dm && (s.rx < 0.14 || ex.elapsed >= 0.22)) {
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
      <BinCrate count={queue.length} bookendRef={bookendRef} />
      {queue.map((t, i) => {
        const ti = p.info(t);
        return (
          <Sleeve3D
            key={t.id}
            i={i}
            isNow={i === idx}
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

/* ---------- main queue staging bay ---------- */
export default function QueueBin(p: Props) {
  const { open, queue, idx, arts, repeat, liveFrac, info, fmt } = p;
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const wellRef = useRef<HTMLDivElement>(null);
  const scrollY = useRef(0);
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
      e.preventDefault();
      ignorePointer.current = true;
      const dy = e.deltaMode === 1 ? e.deltaY * 32 : e.deltaMode === 2 ? e.deltaY * 240 : e.deltaY;
      wheelAccum.current += dy;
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
  }, []);

  useEffect(() => {
    const viewH = wellRef.current?.clientHeight ?? 500;
    if (safeHover === null) {
      const contentH = TOP_PAD + Math.max(0, queue.length - 1) * STEP_Y + THICK / 2 + BOOKEND_GAP + BOOKEND_THICK + 40;
      const maxScroll = Math.max(0, contentH - viewH);
      if (scrollY.current > maxScroll) scrollY.current = maxScroll;
      return;
    }
    const contentH = TOP_PAD + Math.max(0, queue.length - 1) * STEP_Y + H + GAP + BOOKEND_THICK + 28;
    const maxScroll = Math.max(0, contentH - viewH);
    const sleeveTop = safeHover === 0 ? 0 : Math.max(0, TOP_PAD + safeHover * STEP_Y - 22);
    const sleeveBottom = TOP_PAD + safeHover * STEP_Y + H + GAP + BOOKEND_THICK + 20;
    let next = scrollY.current;
    if (sleeveTop < next) next = sleeveTop;
    else if (sleeveBottom > next + viewH) next = sleeveBottom - viewH;
    scrollY.current = Math.max(0, Math.min(maxScroll, next));
  }, [safeHover, queue.length]);

  const handleWellPointerMove = (e: React.PointerEvent) => {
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
    if (i === idx || !p.onLaunch || !open || prefersReducedMotion()) {
      p.onJump(i);
      return;
    }
    setHoverIdx(i);
    extractRef.current = { id: t.id, elapsed: 0, fired: false };
    p.onExtractStart?.(i);
  };

  const totalSecs = queue.reduce((sum, t) => sum + (t.duration || 0), 0);

  return (
    <aside className={"tray" + (open ? " open" : "")}>
      <div className="tray-head">
        <div className="tray-meta">
          <h2>Queue</h2>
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
        {queue.length > 0 ? (
          <Canvas
            flat
            shadows
            dpr={[1, 2]}
            frameloop={open ? "always" : "demand"}
            camera={{ fov: FOV, near: 10, far: 4000 }}
            onPointerMissed={() => {
              if (!extractRef.current) setHoverIdx(null);
            }}
          >
            <color attach="background" args={["#cac9c3"]} />
            <CameraRig scrollY={scrollY} />
            <HoverCatch
              count={queue.length}
              hoverIdx={safeHover}
              ignorePointer={ignorePointer}
              extractRef={extractRef}
              onClear={() => setHoverIdx(null)}
            />
            <ambientLight intensity={1.45} />
            <directionalLight
              position={[-300, 400, 500]}
              intensity={2.1}
              castShadow
              shadow-mapSize={[2048, 2048]}
              shadow-camera-left={-300}
              shadow-camera-right={300}
              shadow-camera-top={700}
              shadow-camera-bottom={-1400}
              shadow-bias={-0.0005}
              shadow-normalBias={1}
            />
            <CrateScene
              queue={queue}
              idx={idx}
              hoverIdx={safeHover}
              activeOnPlatterId={p.activeOnPlatterId ?? null}
              flyingId={p.flyingId ?? null}
              arts={arts}
              liveFrac={liveFrac}
              ignorePointer={ignorePointer}
              extractRef={extractRef}
              grooveTex={grooveTex}
              info={info}
              fmt={fmt}
              onHover={setHoverIdx}
              onRequestSelect={handleRequestSelect}
              onLaunch={p.onLaunch}
              onRemove={(i) => {
                if (extractRef.current?.id === queue[i]?.id) extractRef.current = null;
                p.onRemove(i);
                if (safeHover === i) setHoverIdx(null);
              }}
            />
          </Canvas>
        ) : (
          <p className="empty">Nothing queued.</p>
        )}
      </div>
    </aside>
  );
}
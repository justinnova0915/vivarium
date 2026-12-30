import { Canvas, useFrame, useThree } from "@react-three/fiber";
import type { ThreeEvent } from "@react-three/fiber";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import * as THREE from "three";
import { Button } from "../components/Button";
import type { AlbumGroup } from "../library/types";
import {
  drawCroppedArt,
  drawGrooveCanvas,
  drawLabelCanvas,
  easeInOutCubic,
  easeOutCubic,
  easeOutQuart,
  FONT_STACK,
  getCachedImage,
  makeSheenTex,
  prefersReducedMotion,
  registerImage,
  trimText,
  TWO_PI,
} from "../lib/media";
import { BoxMaterials, NO_RAYCAST } from "../components/jacket3d";
import "./Inspect.css";
import "./AlbumEditor.css";

export type InspectTrack = {
  id: string;
  key: string;
  title: string;
  artist: string;
  duration: number;
};

export type AlbumOption = {
  album: string;
  artist: string;
  art?: string | null;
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
  light?: { x: number; y: number; ambient: number };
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
  albums?: AlbumGroup[];
  arts?: Record<string, string>;
  onSaveAlbum?: (album: string | null, lock: boolean, trackPaths: string[]) => Promise<void> | void;
};

type Slot = { album: string; sub: string; art?: string | null; isNew?: boolean };
type WindowSlot = { slot: Slot; index: number };
type SlotRefMap = Map<number, THREE.Group | null>;

const J = 280;
const CARD_T = 1.4;
const CAVITY = 3.2;
const WALL = 2.6;
const DISC_R = 131;
const DISC_T = 1.6;

const DISC_TUCKED = -4;
const DISC_REST = 28;
const DISC_HOVER_PEEK = 54;
const DISC_OUT = 196;
const DISC_MAX = 220;
const DISC_SNAP_MID = 110;

const INSPECT_FOV = 28;
const MAX_OCCLUDERS = 8;
const OCCLUDER_INDICES = Array.from({ length: MAX_OCCLUDERS }, (_, i) => i);

const ENTER_MS = 380;
const EXIT_MS = 320;
const PLAY_EXIT_MS = 820;
const EDITOR_FLIP_MS = 360;
const REST_Y = 20;
const MAX_SCRIM_ALPHA = 0.94;
const MAX_SHADOW_ALPHA = 0.14;
const LAND_FADE_MS = 320;
const IMG_WAIT_FALLBACK_MS = 70;

const TEX = 1024;
const HEAD_H = 160;
const LIST_TOP = 176;
const LIST_BOTTOM = 974;
const LIST_VIEW_H = LIST_BOTTOM - LIST_TOP;
const ROW_H = 68;

const SLEEVE_W = 200;
const SLOT_SPACING = 228;
const WHEEL_WINDOW = 5;

const BTN_PLAY = { x: 724, w: 86, label: "PLAY" };
const BTN_NEXT = { x: 820, w: 82, label: "NEXT" };
const BTN_ADD = { x: 912, w: 68, label: "+Q" };

const EMPTY_ITEM: InspectItem = {
  source: "library",
  title: "",
  artist: "",
  kind: "release",
  duration: 0,
  art: null,
  tracks: [],
};

const norm = (s: string) => s.trim().toLowerCase();

const imageCache = new Map<string, HTMLImageElement>();
const inflightImages = new Map<string, Promise<HTMLImageElement | null>>();

function loadDecodedImage(url: string): Promise<HTMLImageElement | null> {
  const cached = imageCache.get(url) ?? getCachedImage(url);
  if (cached && cached.complete && cached.naturalWidth > 0) {
    imageCache.set(url, cached);
    return Promise.resolve(cached);
  }
  const existing = inflightImages.get(url);
  if (existing) return existing;

  const p = new Promise<HTMLImageElement | null>((resolve) => {
    const el = new Image();
    if (
      !url.startsWith("blob:") &&
      !url.startsWith("data:") &&
      !url.startsWith("asset:") &&
      !url.startsWith("http://asset.localhost")
    ) {
      el.crossOrigin = "anonymous";
    }
    el.decoding = "async";
    el.src = url;

    const finish = () => {
      inflightImages.delete(url);
      if (el.naturalWidth > 0) {
        imageCache.set(url, el);
        registerImage(url, el);
        resolve(el);
      } else {
        resolve(null);
      }
    };

    if (typeof el.decode === "function") {
      el.decode().then(finish).catch(() => {
        el.onload = finish;
        el.onerror = () => {
          inflightImages.delete(url);
          resolve(null);
        };
      });
    } else {
      el.onload = finish;
      el.onerror = () => {
        inflightImages.delete(url);
        resolve(null);
      };
    }
  });

  inflightImages.set(url, p);
  return p;
}

function JacketShell3D({
  size = J,
  frontTex,
}: {
  size?: number;
  frontTex: THREE.Texture;
}) {
  const scale = size / J;
  const edgeColor = "#bcbab4";
  const innerColor = "#242422";

  return (
    <group scale={scale}>
      <mesh raycast={NO_RAYCAST} position={[0, 0, (CAVITY + CARD_T) / 2]}>
        <boxGeometry args={[J, J, CARD_T]} />
        <BoxMaterials
          roughness={0.88}
          faces={[
            edgeColor,
            edgeColor,
            edgeColor,
            edgeColor,
            { color: "#d6d5d0", roughness: 0.85 },
            { color: innerColor, roughness: 0.96 },
          ]}
        />
      </mesh>
      <mesh
        position={[0, 0, (CAVITY + CARD_T) / 2 + CARD_T / 2 + 0.08]}
        raycast={NO_RAYCAST}
      >
        <planeGeometry args={[J, J]} />
        <meshStandardMaterial map={frontTex} roughness={0.82} />
      </mesh>

      <mesh position={[0, 0, -(CAVITY + CARD_T) / 2]} raycast={NO_RAYCAST}>
        <boxGeometry args={[J, J, CARD_T]} />
        <BoxMaterials
          roughness={0.88}
          faces={[
            edgeColor,
            edgeColor,
            edgeColor,
            edgeColor,
            { color: innerColor, roughness: 0.96 },
            { color: "#ecebe6", roughness: 0.88 },
          ]}
        />
      </mesh>

      <mesh position={[-J / 2 + WALL / 2, 0, 0]} raycast={NO_RAYCAST}>
        <boxGeometry args={[WALL, J, CAVITY]} />
        <meshStandardMaterial color={edgeColor} roughness={0.88} />
      </mesh>
      <mesh position={[0, J / 2 - WALL / 2, 0]} raycast={NO_RAYCAST}>
        <boxGeometry args={[J - WALL, WALL, CAVITY]} />
        <meshStandardMaterial color={edgeColor} roughness={0.88} />
      </mesh>
      <mesh position={[0, -J / 2 + WALL / 2, 0]} raycast={NO_RAYCAST}>
        <boxGeometry args={[J - WALL, WALL, CAVITY]} />
        <meshStandardMaterial color={edgeColor} roughness={0.88} />
      </mesh>
    </group>
  );
}

const WheelSleeve3D = memo(function WheelSleeve3D({
  slot,
  index,
  focused,
  hovered,
  grooveTex,
  sheenTex,
  onFocus,
  onHover,
}: {
  slot: Slot;
  index: number;
  focused: boolean;
  hovered: boolean;
  grooveTex: THREE.Texture;
  sheenTex: THREE.Texture;
  onFocus: (idx: number) => void;
  onHover: (idx: number | null) => void;
}) {
  const discRef = useRef<THREE.Group>(null);
  const [img, setImg] = useState<HTMLImageElement | null>(() =>
    slot.art ? imageCache.get(slot.art) ?? getCachedImage(slot.art) ?? null : null
  );

  useEffect(() => {
    const url = slot.art;
    if (!url) {
      setImg(null);
      return;
    }
    const cached = imageCache.get(url) ?? getCachedImage(url);
    if (cached && cached.complete && cached.naturalWidth > 0) {
      imageCache.set(url, cached);
      setImg(cached);
      return;
    }
    let dead = false;
    loadDecodedImage(url).then((el) => {
      if (!dead && el) setImg(el);
    });
    return () => {
      dead = true;
    };
  }, [slot.art]);

  const accent = focused || hovered;

  const { frontCanvas, frontTex, labelCanvas, labelTex } = useMemo(() => {
    const fc = document.createElement("canvas");
    fc.width = fc.height = 512;
    const ft = new THREE.CanvasTexture(fc);
    ft.colorSpace = THREE.SRGBColorSpace;
    ft.anisotropy = 4;

    const lc = document.createElement("canvas");
    lc.width = lc.height = 256;
    const lt = new THREE.CanvasTexture(lc);
    lt.colorSpace = THREE.SRGBColorSpace;
    lt.anisotropy = 2;

    return { frontCanvas: fc, frontTex: ft, labelCanvas: lc, labelTex: lt };
  }, []);

  useEffect(
    () => () => {
      frontTex.dispose();
      labelTex.dispose();
    },
    [frontTex, labelTex]
  );

  useEffect(() => {
    const g = frontCanvas.getContext("2d")!;
    drawCroppedArt(g, img, slot.isNew ? `+ ${slot.album}` : slot.album, 512, { font: FONT_STACK });
    g.strokeStyle = accent ? "#ff4f1f" : "rgba(23,23,22,0.28)";
    g.lineWidth = accent ? 10 : 3;
    g.strokeRect(1.5, 1.5, 509, 509);
    frontTex.needsUpdate = true;

    drawLabelCanvas(labelCanvas, img, slot.album, slot.sub, {
      spindleR: 11,
      border: true,
      font: FONT_STACK,
    });
    labelTex.needsUpdate = true;
  }, [frontCanvas, frontTex, labelCanvas, labelTex, slot.album, slot.sub, slot.isNew, img, accent]);

  const goalSlide = focused ? DISC_HOVER_PEEK * 0.65 : hovered ? DISC_REST : DISC_TUCKED;

  useFrame((_, dtRaw) => {
    if (!discRef.current) return;
    const dt = Math.min(dtRaw, 0.05);
    discRef.current.position.x += (goalSlide - discRef.current.position.x) * (1 - Math.exp(-dt * 12));
  });

  return (
    <group
      name={`wheel-slot-${index}`}
      onPointerOver={(e: ThreeEvent<PointerEvent>) => {
        e.stopPropagation();
        onHover(index);
      }}
      onPointerOut={() => onHover(null)}
      onClick={(e: ThreeEvent<MouseEvent>) => {
        e.stopPropagation();
        onFocus(index);
      }}
    >
      <group ref={discRef} position={[DISC_TUCKED, 0, 0]}>
        <group>
          <mesh rotation={[Math.PI / 2, 0, 0]} raycast={NO_RAYCAST}>
            <cylinderGeometry args={[SLEEVE_W * 0.44, SLEEVE_W * 0.44, 1.4, 72]} />
            <meshStandardMaterial color="#111110" roughness={0.46} metalness={0.08} />
          </mesh>
          {[1, -1].map((side) => (
            <group key={side} rotation={[0, side < 0 ? Math.PI : 0, 0]}>
              <mesh position={[0, 0, 0.73]} raycast={NO_RAYCAST}>
                <circleGeometry args={[SLEEVE_W * 0.438, 72]} />
                <meshStandardMaterial map={grooveTex} roughness={0.38} metalness={0.12} />
              </mesh>
              <mesh position={[0, 0, 0.76]} raycast={NO_RAYCAST}>
                <circleGeometry args={[SLEEVE_W * 0.136, 48]} />
                <meshStandardMaterial map={labelTex} roughness={0.82} />
              </mesh>
              <mesh position={[0, 0, 0.79]} raycast={NO_RAYCAST}>
                <circleGeometry args={[SLEEVE_W * 0.438, 72]} />
                <meshBasicMaterial map={sheenTex} transparent opacity={0.2} depthWrite={false} />
              </mesh>
            </group>
          ))}
        </group>
      </group>
      <JacketShell3D size={SLEEVE_W} frontTex={frontTex} />
    </group>
  );
});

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

function originToPose(
  origin: InspectOrigin | null,
  w: number,
  h: number,
  worldPerPx: number,
  inspectCamDistPx: number
) {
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
  mode: "waiting" | "enter" | "idle" | "exit" | "play-exit" | "finishing";
  startMs: number;
  durationMs: number;
  from: Pose | null;
  to: Pose | null;
  exitFired: boolean;
  settledAtMs: number;
  enterFrames: number;
  finishFrames: number;
  playTrackIdx: number;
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
  discY: number;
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
  info: React.RefObject<HTMLDivElement | null>;
  bar: React.RefObject<HTMLDivElement | null>;
};

type ControlRef = {
  tuckAndExit: () => void;
  playAndExit: (trackIdx: number) => void;
};

function drawFrontCanvas(c: HTMLCanvasElement, img: HTMLImageElement | null, title: string) {
  if (c.width !== TEX || c.height !== TEX) {
    c.width = TEX;
    c.height = TEX;
  }
  const g = c.getContext("2d")!;
  drawCroppedArt(g, img, title, TEX);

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
    editor?: {
      tracks: InspectTrack[];
      selected: Set<string>;
      moved: Set<string>;
    };
  }
) {
  if (c.width !== TEX || c.height !== TEX) {
    c.width = TEX;
    c.height = TEX;
  }
  const g = c.getContext("2d")!;
  const { item, fmt, scrollY, hover, hasNext, hasAdd, editor } = p;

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

  const listTracks = editor ? editor.tracks : item.tracks;
  const metaLine = [
    item.artist || "Unknown artist",
    item.kind === "single" ? "CUT" : `${listTracks.length} TRACK${listTracks.length === 1 ? "" : "S"}`,
    item.duration ? fmt(item.duration) : "",
  ]
    .filter(Boolean)
    .join("  ·  ");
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

  const totalH = listTracks.length * ROW_H;
  const maxScroll = Math.max(0, totalH - LIST_VIEW_H);
  const clampedScroll = Math.max(0, Math.min(maxScroll, scrollY));

  listTracks.forEach((tr, i) => {
    const ry = LIST_TOP + i * ROW_H - clampedScroll;
    if (ry + ROW_H < LIST_TOP || ry > LIST_BOTTOM) return;

    const isSelected = Boolean(editor?.selected.has(tr.key));
    const isMoved = Boolean(editor?.moved.has(tr.key));
    const isActive = !editor && Boolean(item.isCurrent) && i === (item.activeTrackIdx ?? 0);
    const isRowHov = !editor && hover?.row === i;

    if (isMoved) g.globalAlpha = 0.35;

    if (isSelected || isActive) {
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

    if (editor) {
      g.strokeStyle = isSelected ? "#ff4f1f" : "rgba(23,23,22,0.45)";
      g.lineWidth = 3;
      g.strokeRect(42, midY - 14, 28, 28);
      if (isSelected) {
        g.fillStyle = "#ff4f1f";
        g.fillRect(48, midY - 8, 16, 16);
      }

      g.fillStyle = "rgba(23, 23, 22, 0.45)";
      g.font = `700 20px ${FONT_STACK}`;
      g.textAlign = "left";
      g.fillText(String(i + 1).padStart(2, "0"), 88, midY);

      g.fillStyle = "#171716";
      g.font = `${isSelected ? 700 : 500} 24px ${FONT_STACK}`;
      g.fillText(trimText(g, tr.title, TEX - 260), 138, midY);

      g.fillStyle = "rgba(23, 23, 22, 0.56)";
      g.font = `500 20px ${FONT_STACK}`;
      g.textAlign = "right";
      g.fillText(tr.duration ? fmt(tr.duration) : "--:--", TEX - 44, midY);
    } else {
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
        g.fillStyle = activeBtn
          ? action === "play"
            ? "#ff4f1f"
            : "#171716"
          : isRowHov
            ? "#e8e7e3"
            : "rgba(232,231,227,0.7)";
        g.fillRect(b.x, by, b.w, bh);
        g.strokeStyle = activeBtn
          ? action === "play"
            ? "#b83714"
            : "#171716"
          : isRowHov
            ? "#171716"
            : "rgba(23,23,22,0.2)";
        g.lineWidth = 2;
        g.strokeRect(b.x + 1, by + 1, b.w - 2, bh - 2);
        g.fillStyle = activeBtn
          ? action === "play"
            ? "#171716"
            : "#e8e7e3"
          : isRowHov
            ? "#171716"
            : "rgba(23,23,22,0.6)";
        g.font = `700 16px ${FONT_STACK}`;
        g.textAlign = "center";
        g.fillText(b.label, b.x + b.w / 2, midY + 0.5);
      };

      drawChip(BTN_PLAY, "play");
      if (hasNext) drawChip(BTN_NEXT, "next");
      if (hasAdd) drawChip(BTN_ADD, "add");
    }

    g.globalAlpha = 1;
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
  g.fillText(editor ? "CLICK TO CHECK · DRAG ONTO SLEEVE TO MOVE" : "VIVARIUM / LINER CARD", 42, 999);
  if (maxScroll > 0) {
    g.textAlign = "right";
    g.fillText(`SCROLL · ${listTracks.length} TRACKS`, TEX - 42, 999);
  }

  g.strokeStyle = "rgba(23,23,22,0.24)";
  g.lineWidth = 3;
  g.strokeRect(1.5, 1.5, TEX - 3, TEX - 3);
}

function hitBackCanvas(
  cx: number,
  cy: number,
  item: InspectItem,
  scrollY: number,
  hasNext: boolean,
  hasAdd: boolean
): BackHit {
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
  if (chrome.top.current) {
    chrome.top.current.style.opacity = String(uiA);
    chrome.top.current.style.transform = `translate3d(0, 0, 0)`;
  }
  if (chrome.dock.current) {
    chrome.dock.current.style.opacity = String(uiA);
    chrome.dock.current.style.transform = `translate3d(0, ${dockOffsetY.toFixed(2)}px, 0)`;
  }
  if (chrome.info.current) {
    chrome.info.current.style.opacity = "1";
    chrome.info.current.style.transform = "translate3d(0, 0, 0)";
  }
  if (chrome.bar.current) {
    chrome.bar.current.style.opacity = "1";
    chrome.bar.current.style.transform = "translate3d(0, 0, 0)";
  }
}

function applyPlayExitChrome(chrome: ChromeRefs, scrimA: number, slideP: number) {
  const e = easeInOutCubic(Math.max(0, Math.min(1, slideP)));
  const fade = Math.max(0, 1 - e * 1.15);
  if (chrome.scrim.current) chrome.scrim.current.style.opacity = String(scrimA * MAX_SCRIM_ALPHA);
  if (chrome.top.current) {
    chrome.top.current.style.opacity = String(fade);
    chrome.top.current.style.transform = `translate3d(0, ${(-42 * e).toFixed(2)}px, 0)`;
  }
  if (chrome.dock.current) {
    chrome.dock.current.style.opacity = "1";
    chrome.dock.current.style.transform = `translate3d(0, 0, 0)`;
  }
  if (chrome.info.current) {
    chrome.info.current.style.opacity = String(fade);
    chrome.info.current.style.transform = `translate3d(${(-48 * e).toFixed(2)}px, 0, 0)`;
  }
  if (chrome.bar.current) {
    chrome.bar.current.style.opacity = String(fade);
    chrome.bar.current.style.transform = `translate3d(${(48 * e).toFixed(2)}px, 0, 0)`;
  }
}

function syncLight(
  light: THREE.DirectionalLight | null,
  ambient: THREE.AmbientLight | null,
  x: number,
  y: number,
  z: number,
  queueBlend = 0,
  source?: InspectOrigin["light"],
  sourceMix = 0
) {
  if (!light) return;
  const b = Math.max(0, Math.min(1, queueBlend));
  const m = source ? Math.max(0, Math.min(1, sourceMix)) : 0;
  let dx = -55 - 205 * b;
  let dy = 75 + 25 * b;
  if (source) {
    dx += (source.x - dx) * m;
    dy += (source.y - dy) * m;
  }
  light.position.set(x + dx, y + dy, z + 680);
  light.target.position.set(x, y, z);
  light.target.updateMatrixWorld();
  if (ambient) ambient.intensity = 1.32 + ((source?.ambient ?? 1.32) - 1.32) * m;
}

function InspectScene(p: {
  item: InspectItem;
  phase: InspectPhase;
  openSeq: number;
  origin: InspectOrigin | null;
  getOrigin?: () => InspectOrigin | null;
  onSourceHidden?: (hidden: boolean) => void;
  keepSourceHiddenRef: React.MutableRefObject<boolean>;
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
  onPlayExitComplete: (trackIdx: number) => void;
  editingAlbum: boolean;
  editorTracks: InspectItem["tracks"];
  editorSelected: Set<string>;
  editorMoved: Set<string>;
  editorScrollRef: React.MutableRefObject<number>;
  editorScrollTick: number;
  wheelSlots: WindowSlot[];
  focusIdx: number;
  wheelGoalRef: React.MutableRefObject<number>;
  hoverAlbumRef: React.MutableRefObject<string | null>;
  onToggleTrack: (key: string) => void;
  onSelectFocus: (idx: number) => void;
  onHoverSlotChange: (idx: number | null) => void;
  onStartDragTracks: (key: string, clientX: number, clientY: number) => void;
}) {
  const {
    item,
    phase,
    openSeq,
    chrome,
    controlRef,
    scrollRef,
    scrollTick,
    keepSourceHiddenRef,
    editingAlbum,
    editorTracks,
    editorSelected,
    editorMoved,
    editorScrollRef,
    editorScrollTick,
    wheelSlots,
    focusIdx,
    wheelGoalRef,
    hoverAlbumRef,
  } = p;
  const { camera, size, scene, gl, invalidate } = useThree();
  const rootRef = useRef<THREE.Group>(null);
  const jacketRef = useRef<THREE.Group>(null);
  const discGroupRef = useRef<THREE.Group>(null);
  const discSpinRef = useRef<THREE.Group>(null);
  const wheelGroupRef = useRef<THREE.Group>(null);
  const [slotRefs] = useState<SlotRefMap>(() => new Map());
  const [hoveredSlot, setHoveredSlot] = useState<number | null>(null);
  const occluderGroupRef = useRef<THREE.Group>(null);
  const occluderMeshRefs = useRef<(THREE.Mesh | null)[]>([]);
  const lightRef = useRef<THREE.DirectionalLight | null>(null);
  const ambientRef = useRef<THREE.AmbientLight>(null);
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

  const editorAnimRef = useRef({
    progress: 0,
    startMs: 0,
    lastEditing: editingAlbum,
    fromProgress: 0,
    startRotY: 0,
    wheelPos: 0,
  });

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
    playTrackIdx: 0,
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
    discY: 0,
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

  const frontCanvas = useMemo(() => document.createElement("canvas"), []);
  const backCanvas = useMemo(() => document.createElement("canvas"), []);
  const grooveCanvas = useMemo(() => document.createElement("canvas"), []);
  const labelCanvas = useMemo(() => document.createElement("canvas"), []);

  const makeTex = (c: HTMLCanvasElement) => {
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 8;
    return t;
  };
  const frontTex = useMemo(() => makeTex(frontCanvas), [frontCanvas]);
  const backTex = useMemo(() => makeTex(backCanvas), [backCanvas]);
  const grooveTex = useMemo(() => makeTex(grooveCanvas), [grooveCanvas]);
  const labelTex = useMemo(() => makeTex(labelCanvas), [labelCanvas]);
  const sheenTex = useMemo(() => makeSheenTex(0.55, 0.45), []);

  useEffect(
    () => () => {
      frontTex.dispose();
      backTex.dispose();
      grooveTex.dispose();
      labelTex.dispose();
      sheenTex.dispose();
      clearTimeout(waitTimerRef.current);
    },
    [frontTex, backTex, grooveTex, labelTex, sheenTex]
  );

  const bandSig = useMemo(
    () => computeBandFracs(item.tracks).map((f) => f.toFixed(4)).join(","),
    [item.tracks]
  );

  useEffect(() => {
    drawGrooveCanvas(grooveCanvas, bandSig ? bandSig.split(",").map(Number) : [], {
      bg: "#111110",
      rim: true,
    });
    grooveTex.needsUpdate = true;
    invalidate();
  }, [grooveCanvas, grooveTex, bandSig, invalidate]);

  useEffect(() => {
    const url = item.art;
    const resumeIfWaiting = () => {
      if (flightRef.current.mode === "waiting") {
        clearTimeout(waitTimerRef.current);
        flightRef.current.mode = prefersReducedMotion() ? "idle" : "enter";
        flightRef.current.startMs = 0;
        flightRef.current.enterFrames = 0;
      }
    };
    if (!url) {
      setImg(null);
      resumeIfWaiting();
      return;
    }

    const cached = getCachedImage(url);
    if (cached) {
      setImg(cached);
      resumeIfWaiting();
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
        drawLabelCanvas(labelCanvas, el, pRef.current.item.title, pRef.current.item.artist, {
          spindleR: 11,
          border: true,
          font: FONT_STACK,
        });
        labelTex.needsUpdate = true;
      }
      resumeIfWaiting();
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
    drawLabelCanvas(labelCanvas, img, item.title, item.artist, {
      spindleR: 11,
      border: true,
      font: FONT_STACK,
    });
    labelTex.needsUpdate = true;
    invalidate();
  }, [labelCanvas, labelTex, img, item.title, item.artist, invalidate]);

  useEffect(() => {
    drawBackCanvas(backCanvas, {
      item,
      fmt: pRef.current.fmt,
      scrollY: editingAlbum ? editorScrollRef.current : scrollRef.current,
      hover: hoverBack,
      hasNext: p.hasNext,
      hasAdd: p.hasAdd,
      editor: editingAlbum
        ? { tracks: editorTracks, selected: editorSelected, moved: editorMoved }
        : undefined,
    });
    backTex.needsUpdate = true;
    invalidate();
  }, [
    backCanvas,
    backTex,
    item,
    hoverBack,
    p.hasNext,
    p.hasAdd,
    scrollTick,
    scrollRef,
    editingAlbum,
    editorTracks,
    editorSelected,
    editorMoved,
    editorScrollRef,
    editorScrollTick,
    invalidate,
  ]);

  useEffect(() => {
    const ea = editorAnimRef.current;
    if (ea.lastEditing !== editingAlbum) {
      ea.lastEditing = editingAlbum;
      ea.fromProgress = ea.progress;
      ea.startMs = performance.now();
      if (editingAlbum) {
        ea.startRotY = animRef.current.isBack ? Math.PI : 0;
        ea.wheelPos = wheelGoalRef.current;
      }
    }
  }, [editingAlbum, wheelGoalRef]);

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
    drawLabelCanvas(labelCanvas, syncImg, curItem.title, curItem.artist, {
      spindleR: 11,
      border: true,
      font: FONT_STACK,
    });
    labelTex.needsUpdate = true;
    drawGrooveCanvas(grooveCanvas, computeBandFracs(curItem.tracks), { bg: "#111110", rim: true });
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

    gl.domElement.style.opacity = "1";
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
    a.discY = 0;
    a.targetSlide = DISC_REST;
    a.discAngle = 0;
    a.discSpinVel = 0;
    a.discHovered = false;
    a.suppressDiscHover = false;
    a.dragging = "none";
    a.isBack = false;

    editorAnimRef.current.progress = 0;
    editorAnimRef.current.fromProgress = 0;
    editorAnimRef.current.startMs = 0;
    editorAnimRef.current.lastEditing = false;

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
    if (discGroupRef.current) discGroupRef.current.position.set(a.slide, a.discY, 0);
    if (discSpinRef.current) discSpinRef.current.rotation.z = 0;
    if (shadowPlaneRef.current) shadowPlaneRef.current.position.z = a.posZ - 165;
    syncLight(
      lightRef.current,
      ambientRef.current,
      a.posX,
      a.posY,
      a.posZ,
      reduced ? 0 : Math.min(1, a.rotX / 1.0),
      startOrigin?.light,
      reduced ? 0 : 1
    );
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
    animRef.current.discY = 0;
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
    if (!keepSourceHiddenRef.current) setSourceHidden(false);
    invalidate();
  }, [phase, camera, size.width, size.height, chrome, invalidate, setSourceHidden, keepSourceHiddenRef]);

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
      playAndExit: (trackIdx: number) => {
        clearTimeout(waitTimerRef.current);
        const fl = flightRef.current;
        const a = animRef.current;
        a.dragging = "none";
        a.discHovered = false;

        if (prefersReducedMotion() || fl.mode === "waiting") {
          fl.mode = "idle";
          fl.exitFired = true;
          if (occluderGroupRef.current) occluderGroupRef.current.visible = false;
          if (rootRef.current) rootRef.current.visible = false;
          if (shadowMatRef.current) shadowMatRef.current.opacity = 0;
          applyChrome(chrome, 0, 0, 10);
          pRef.current.onPlayExitComplete(trackIdx);
          return;
        }

        const c = camCacheRef.current;
        const { worldPerPx } = cameraMetrics(size.width, size.height, INSPECT_FOV);
        const curVpX = size.width / 2 - c.ox;
        const curVpY = size.height / 2 - c.oy;
        const curCamDistPx = Math.max(100, c.z / worldPerPx);

        fl.mode = "play-exit";
        fl.startMs = 0;
        fl.durationMs = PLAY_EXIT_MS;
        fl.exitFired = false;
        fl.playTrackIdx = trackIdx;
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
          x: 0,
          y: REST_Y,
          z: 0,
          scale: 1,
          rotX: 0,
          rotY: shortestToFront(a.rotY),
          slide: DISC_OUT,
          vpX: size.width / 2,
          vpY: size.height / 2,
          camDistPx: curCamDistPx,
        };
        if (occluderGroupRef.current) occluderGroupRef.current.visible = false;
        invalidate();
      },
    };
  }, [controlRef, camera, size.width, size.height, chrome, invalidate, setSourceHidden]);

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
      if (wheelGroupRef.current) wheelGroupRef.current.visible = false;
      return;
    }

    const now = performance.now();
    const dt = Math.min(dtRaw, 0.05);
    const a = animRef.current;
    const fl = flightRef.current;
    let lightBlend = 0;
    let sourceLight: InspectOrigin["light"];
    let sourceMix = 0;

    if (fl.mode === "waiting") {
      if (occluderGroupRef.current) occluderGroupRef.current.visible = false;
      if (rootRef.current) rootRef.current.visible = false;
      if (wheelGroupRef.current) wheelGroupRef.current.visible = false;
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
        syncLight(
          lightRef.current,
          ambientRef.current,
          a.posX,
          a.posY,
          a.posZ,
          target.rotX > 0.15 ? 1 : 0,
          liveOrigin.light,
          1
        );
      }

      fl.finishFrames += 1;
      if (fl.finishFrames === 1) {
        setSourceHidden(false);
        fl.startMs = 0;
        return;
      }
      if (fl.finishFrames < 3) return;
      if (fl.startMs === 0) fl.startMs = now;
      const fade = Math.min(1, (now - fl.startMs) / LAND_FADE_MS);
      gl.domElement.style.opacity = String(1 - easeInOutCubic(fade));
      if (fade >= 1) {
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
        if (wheelGroupRef.current) wheelGroupRef.current.visible = false;
        if (shadowMatRef.current) shadowMatRef.current.opacity = 0;
        applyChrome(chrome, 0, 0, 10);
        pRef.current.onExitComplete();
      }
      return;
    }

    if (fl.mode === "play-exit" && fl.from && fl.to) {
      if (fl.startMs === 0) fl.startMs = now;
      const t = Math.max(0, Math.min(1, (now - fl.startMs) / fl.durationMs));
      const f = fl.from;
      const to = fl.to;

      const uiSlideP = Math.min(1, t / 0.36);
      const scrimFadeP = Math.max(0, Math.min(1, (t - 0.16) / 0.44));
      const scrimA = 1 - easeOutCubic(scrimFadeP);
      const discP = Math.max(0, Math.min(1, (t - 0.22) / 0.78));
      const discE = easeInOutCubic(discP);
      const orientE = easeOutCubic(Math.min(1, t / 0.32));

      applyPlayExitChrome(chrome, scrimA, uiSlideP);

      a.posX = f.x + (to.x - f.x) * orientE;
      a.posY = f.y + (to.y - f.y) * orientE - Math.pow(discE, 1.65) * 760;
      a.posZ = f.z + (to.z - f.z) * orientE;
      a.scale = f.scale + (to.scale - f.scale) * orientE;
      a.rotX = f.rotX + (to.rotX - f.rotX) * orientE;
      a.rotY = f.rotY + (to.rotY - f.rotY) * orientE;
      a.slide = f.slide + Math.pow(discE, 1.5) * 780;
      a.discY = 0;
      a.discAngle += dt * (2.5 + discE * 12);

      if (shadowMatRef.current) shadowMatRef.current.opacity = MAX_SHADOW_ALPHA * scrimA;

      if (t >= 1 && !fl.exitFired) {
        fl.exitFired = true;
        fl.mode = "idle";
        if (rootRef.current) rootRef.current.visible = false;
        if (wheelGroupRef.current) wheelGroupRef.current.visible = false;
        if (shadowMatRef.current) shadowMatRef.current.opacity = 0;
        applyChrome(chrome, 0, 0, 10);
        pRef.current.onPlayExitComplete(fl.playTrackIdx);
      }
    } else if (fl.mode === "enter") {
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
      a.discY = 0;
      lightBlend = f.rotX > 0.15 ? 1 - e : 0;
      sourceLight = liveOrigin?.light;
      sourceMix = 1 - easeInOutCubic(t);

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
        a.discY = 0;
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
      a.discY = 0;
      lightBlend = to.rotX > 0.15 ? e : 0;
      sourceLight = (liveOrigin ?? pRef.current.origin)?.light;
      sourceMix = e;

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

      const ea = editorAnimRef.current;
      const goal = editingAlbum ? 1 : 0;
      if (ea.startMs === 0 && ea.progress !== goal) {
        ea.startMs = now;
        ea.fromProgress = ea.progress;
      }
      if (ea.progress !== goal) {
        const t = Math.min(1, (now - ea.startMs) / EDITOR_FLIP_MS);
        const eased = editingAlbum ? easeOutQuart(t) : easeInOutCubic(t);
        ea.progress = ea.fromProgress + (goal - ea.fromProgress) * eased;
        if (t >= 1) ea.progress = goal;
      }
      const ep = ea.progress;

      const k = Math.min(1, dt * (a.dragging !== "none" ? 20 : 11));
      const paraRamp = fl.settledAtMs ? Math.min(1, (now - fl.settledAtMs) / 280) : 0;
      const allowParallax = a.dragging === "none" && !a.isBack && !editingAlbum;
      const paraX = allowParallax ? a.hoverY * 0.032 * paraRamp : 0;
      const paraY = allowParallax ? a.hoverX * 0.038 * paraRamp : 0;

      const showHoverPeek =
        !editingAlbum &&
        a.dragging === "none" &&
        a.discHovered &&
        !a.suppressDiscHover &&
        a.targetSlide <= DISC_SNAP_MID;
      const goalSlide = editingAlbum ? DISC_TUCKED : showHoverPeek ? DISC_HOVER_PEEK : a.targetSlide;

      const inspectRotY = a.rotY + (a.targetRotY + paraY - a.rotY) * k;
      const inspectRotX = a.rotX + (a.targetRotX + paraX - a.rotX) * k;
      const inspectSlide = a.slide + (goalSlide - a.slide) * Math.min(1, dt * (a.dragging === "disc" ? 24 : 11));

      const shift = Math.max(0, (inspectSlide - DISC_REST) * 0.46);
      const inspectPosX = -shift * Math.cos(inspectRotY);

      const editorCardX = -size.width * 0.24 * worldPerPx;
      const editorCardScale = Math.min(1.0, (size.height * 0.52) / J);
      const editorRotY = ea.startRotY + (Math.PI - ea.startRotY) * ep;

      a.posX = inspectPosX + (editorCardX - inspectPosX) * ep;
      a.posY = REST_Y + (0 - REST_Y) * ep;
      a.posZ = 0;
      a.scale = 1 + (editorCardScale - 1) * ep;
      a.rotX = inspectRotX * (1 - ep);
      a.rotY = inspectRotY * (1 - ep) + editorRotY * ep;
      a.slide = inspectSlide;
      a.discY = 0;

      a.discSpinVel *= Math.pow(0.08, dt);
      a.discAngle += a.discSpinVel * dt;

      if (wheelGroupRef.current) {
        wheelGroupRef.current.visible = ep > 0.01;
        const wheelX = size.width * 0.22 * worldPerPx;
        const wheelOffX = size.width * 0.34 * worldPerPx;
        wheelGroupRef.current.position.set(wheelX + (1 - ep) * wheelOffX, 0, 0);

        const dPos = wheelGoalRef.current - ea.wheelPos;
        ea.wheelPos = Math.abs(dPos) > 0.001 ? ea.wheelPos + dPos * (1 - Math.exp(-dt * 14)) : wheelGoalRef.current;

        for (let i = 0; i < wheelSlots.length; i++) {
          const { index: slotIdx } = wheelSlots[i];
          const grp = slotRefs.get(slotIdx);
          if (!grp) continue;
          const offset = slotIdx - ea.wheelPos;
          const abs = Math.abs(offset);
          const visible = abs <= 3.2;
          grp.visible = visible;
          if (!visible) continue;

          const x = -Math.pow(abs, 1.35) * 18;
          const y = -offset * SLOT_SPACING;
          const isFocus = slotIdx === focusIdx;
          const isHov = slotIdx === hoveredSlot;
          const z = isFocus ? 42 : isHov ? 20 : -abs * 32;
          const s = isFocus ? 1.08 : isHov ? 1.0 : Math.max(0.76, 1 - abs * 0.09);

          grp.position.set(x, y, z);
          grp.rotation.set(offset * 0.06, -0.06, 0);
          grp.scale.setScalar(s);
        }
      }
    }

    if (rootRef.current) {
      rootRef.current.visible = true;
      rootRef.current.position.set(a.posX, a.posY, a.posZ);
      rootRef.current.scale.setScalar(a.scale);
    }
    if (jacketRef.current) jacketRef.current.rotation.set(a.rotX, a.rotY, 0);
    if (discGroupRef.current) discGroupRef.current.position.set(a.slide, a.discY, 0);
    if (discSpinRef.current) discSpinRef.current.rotation.z = -a.discAngle;
    if (shadowPlaneRef.current) shadowPlaneRef.current.position.z = a.posZ - 165;
    syncLight(lightRef.current, ambientRef.current, a.posX, a.posY, a.posZ, lightBlend, sourceLight, sourceMix);

    const backNow = Math.cos(a.rotY) < 0;
    if (backNow !== a.isBack) {
      a.isBack = backNow;
      pRef.current.onSideChange(backNow);
      if (!backNow) setHoverBack(null);
    }
  });

  const settleEnterIfDragging = () => {
    const fl = flightRef.current;
    if (fl.mode !== "enter") return;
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
    animRef.current.posZ = 0;
    applyChrome(chrome, 1, 1, 0);
    if (shadowMatRef.current) shadowMatRef.current.opacity = MAX_SHADOW_ALPHA;
    setSourceHidden(true);
  };

  const beginDrag = (e: ThreeEvent<PointerEvent>, mode: "jacket" | "disc", backCandidate: BackHit = null) => {
    const fl = flightRef.current;
    if (
      fl.mode === "exit" ||
      fl.mode === "play-exit" ||
      fl.mode === "finishing" ||
      fl.mode === "waiting" ||
      !isLiveRef.current
    )
      return;
    e.stopPropagation();
    settleEnterIfDragging();
    const a = animRef.current;
    a.dragging = mode;
    if (mode === "jacket") a.targetRotY = a.rotY;
    else a.suppressDiscHover = false;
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

  const handleBackMove = (e: ThreeEvent<PointerEvent>) => {
    e.stopPropagation();
    if (editingAlbum || animRef.current.dragging !== "none" || flightRef.current.mode !== "idle" || !e.uv) return;
    const hit = hitBackCanvas(
      e.uv.x * TEX,
      (1 - e.uv.y) * TEX,
      pRef.current.item,
      scrollRef.current,
      pRef.current.hasNext,
      pRef.current.hasAdd
    );
    setHoverBack((prev) => (prev?.row === hit?.row && prev?.action === hit?.action ? prev : hit));
    pRef.current.onCursorChange(hit ? "pointer" : "grab");
  };

  const handleEditorPointerDown = (e: ThreeEvent<PointerEvent>) => {
    if (!editingAlbum || e.button !== 0 || !e.uv) return;
    const py = (1 - e.uv.y) * TEX;
    if (py < LIST_TOP || py > LIST_BOTTOM) return;
    const idx = Math.floor((py - LIST_TOP + editorScrollRef.current) / ROW_H);
    const tr = editorTracks[idx];
    if (!tr) return;
    e.stopPropagation();
    pRef.current.onStartDragTracks(tr.key, e.clientX, e.clientY);
  };

  const edgeColor = "#bcbab4";
  const innerColor = "#242422";

  return (
    <>
      <ambientLight ref={ambientRef} intensity={1.32} />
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

      <group ref={occluderGroupRef} visible={false}>
        {OCCLUDER_INDICES.map((i) => (
          <mesh
            key={i}
            ref={(el) => {
              occluderMeshRefs.current[i] = el;
            }}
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
          <group
            ref={discGroupRef}
            position={[DISC_TUCKED, 0, 0]}
            onPointerDown={(e) => {
              if (!editingAlbum) beginDrag(e, "disc");
            }}
            onPointerOver={(e) => {
              if (editingAlbum) return;
              e.stopPropagation();
              const fl = flightRef.current;
              if (fl.mode === "exit" || fl.mode === "play-exit" || fl.mode === "finishing") return;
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
              {[1, -1].map((side) => (
                <group key={side} rotation={[0, side < 0 ? Math.PI : 0, 0]}>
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
                </group>
              ))}
            </group>
          </group>

          <mesh
            position={[0, 0, (CAVITY + CARD_T) / 2]}
            castShadow
            receiveShadow
            onPointerDown={(e) => {
              if (!editingAlbum) beginDrag(e, "jacket");
            }}
            onPointerOver={(e) => {
              if (editingAlbum) return;
              e.stopPropagation();
              if (animRef.current.dragging === "none") pRef.current.onCursorChange("grab");
            }}
            onPointerOut={() => {
              if (animRef.current.dragging === "none") pRef.current.onCursorChange("default");
            }}
          >
            <boxGeometry args={[J, J, CARD_T]} />
            <BoxMaterials
              roughness={0.88}
              faces={[
                edgeColor,
                edgeColor,
                edgeColor,
                edgeColor,
                { color: "#d6d5d0", roughness: 0.85 },
                { color: innerColor, roughness: 0.96 },
              ]}
            />
          </mesh>
          <mesh position={[0, 0, (CAVITY + CARD_T) / 2 + CARD_T / 2 + 0.08]} receiveShadow raycast={NO_RAYCAST}>
            <planeGeometry args={[J, J]} />
            <meshStandardMaterial map={frontTex} roughness={0.82} />
          </mesh>

          <mesh
            position={[0, 0, -(CAVITY + CARD_T) / 2]}
            castShadow
            receiveShadow
            onPointerDown={(e) => {
              if (!editingAlbum) beginDrag(e, "jacket");
            }}
          >
            <boxGeometry args={[J, J, CARD_T]} />
            <BoxMaterials
              roughness={0.88}
              faces={[
                edgeColor,
                edgeColor,
                edgeColor,
                edgeColor,
                { color: innerColor, roughness: 0.96 },
                { color: "#ecebe6", roughness: 0.88 },
              ]}
            />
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
              if (editingAlbum) {
                handleEditorPointerDown(e);
                return;
              }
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
              beginDrag(e, "jacket", hit);
            }}
          >
            <planeGeometry args={[J, J]} />
            <meshStandardMaterial map={backTex} roughness={0.88} />
          </mesh>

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

      <group ref={wheelGroupRef} visible={false}>
        {wheelSlots.map(({ slot, index: slotIdx }) => (
          <group
            key={`${slotIdx}:${slot.album}`}
            ref={(el) => {
              if (el) slotRefs.set(slotIdx, el);
              else slotRefs.delete(slotIdx);
            }}
          >
            <WheelSleeve3D
              slot={slot}
              index={slotIdx}
              focused={slotIdx === focusIdx}
              hovered={slotIdx === hoveredSlot}
              grooveTex={grooveTex}
              sheenTex={sheenTex}
              onFocus={(idx) => {
                const s = wheelSlots.find((w) => w.index === idx)?.slot;
                if (s) hoverAlbumRef.current = s.album;
                pRef.current.onSelectFocus(idx);
                wheelGoalRef.current = idx;
              }}
              onHover={(idx) => {
                const s = idx === null ? null : wheelSlots.find((w) => w.index === idx)?.slot;
                hoverAlbumRef.current = s ? s.album : null;
                setHoveredSlot(idx);
                pRef.current.onHoverSlotChange(idx);
              }}
            />
          </group>
        ))}
      </group>
    </>
  );
}

export default function Inspect(p: Props) {
  const {
    item,
    origin,
    getOrigin,
    onSourceHidden,
    fmt,
    albums = [],
    arts = {},
  } = p;

  const [displayItem, setDisplayItem] = useState<InspectItem | null>(item);
  const [phase, setPhase] = useState<InspectPhase>(item ? "enter" : "closed");
  const [openSeq, setOpenSeq] = useState(0);
  const [cursor, setCursor] = useState("default");
  const [scrollTick, setScrollTick] = useState(0);

  const [editingAlbum, setEditingAlbum] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [moved, setMoved] = useState<Set<string>>(() => new Set());
  const [query, setQuery] = useState("");
  const [focusIdx, setFocusIdx] = useState(0);
  const [lock, setLock] = useState(true);
  const [editorScrollTick, setEditorScrollTick] = useState(0);
  const [drag, setDrag] = useState<{ keys: string[]; x: number; y: number } | null>(null);

  const editorScrollRef = useRef(0);
  const wheelGoalRef = useRef(0);
  const hoverSlotRef = useRef<number | null>(null);
  const hoverAlbumRef = useRef<string | null>(null);
  const busyRef = useRef(false);

  const pRef = useRef(p);
  pRef.current = p;

  const wrapRef = useRef<HTMLDivElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const topRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const infoRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const chrome = useMemo<ChromeRefs>(
    () => ({ scrim: scrimRef, top: topRef, dock: dockRef, info: infoRef, bar: barRef }),
    []
  );

  const scrollRef = useRef(0);
  const isBackRef = useRef(false);
  const lastDragEndRef = useRef(0);
  const closingRef = useRef(false);
  const keepSourceHiddenRef = useRef(false);
  const prevOpenRef = useRef<{ source: string; keys: Set<string> } | null>(null);
  const controlRef = useRef<ControlRef>({ tuckAndExit: () => {}, playAndExit: () => {} });

  const handleSideChange = useCallback((isBack: boolean) => {
    isBackRef.current = isBack;
  }, []);

  useLayoutEffect(() => {
    if (item) {
      const prev = prevOpenRef.current;
      const isNewOpen =
        closingRef.current ||
        !prev ||
        prev.source !== item.source ||
        !item.tracks.some((t) => prev.keys.has(t.key));
      prevOpenRef.current = { source: item.source, keys: new Set(item.tracks.map((t) => t.key)) };
      setDisplayItem(item);
      if (isNewOpen) {
        setEditingAlbum(false);
        setSelected(new Set());
        setMoved(new Set());
        setQuery("");
        setFocusIdx(0);
        wheelGoalRef.current = 0;
        hoverSlotRef.current = null;
        hoverAlbumRef.current = null;
        editorScrollRef.current = 0;
        closingRef.current = false;
        keepSourceHiddenRef.current = false;
        scrollRef.current = 0;
        setScrollTick((t) => t + 1);
        setPhase("enter");
        setOpenSeq((s) => s + 1);
        pRef.current.onPhaseChange?.("enter");
      } else {
        const max = Math.max(0, item.tracks.length * ROW_H - LIST_VIEW_H);
        if (scrollRef.current > max) {
          scrollRef.current = max;
          setScrollTick((t) => t + 1);
        }
      }
      return;
    }

    if (!closingRef.current) {
      prevOpenRef.current = null;
      setDisplayItem(null);
      setEditingAlbum(false);
      setPhase("closed");
      if (!keepSourceHiddenRef.current) pRef.current.onSourceHidden?.(false);
      pRef.current.onPhaseChange?.("closed");
    }
  }, [item]);

  const activeItem = displayItem ?? EMPTY_ITEM;

  const slots = useMemo<Slot[]>(() => {
    const map = new Map<string, Slot>();

    for (const a of albums ?? []) {
      const id = a.name.trim();
      if (!id) continue;

      // Exclude only the exact source album.
      if (id === activeItem.title.trim()) continue;

      if (!map.has(id)) {
        const first = a.tracks[0];
        const artKey = a.tracks.find((t) => arts?.[t.key])?.key ?? first?.key;

        map.set(id, {
          album: a.name,
          sub: first?.artist ?? "",
          art: artKey ? arts?.[artKey] ?? null : null,
        });
      }
    }

    const q = norm(query);

    const list = [...map.values()]
      .filter((s) => {
        if (!q) return true;

        const album = (albums ?? []).find((a) => a.name === s.album);

        return (
          norm(s.album).includes(q) ||
          album?.tracks.some(
            (t) =>
              norm(t.artist).includes(q) ||
              norm(t.title).includes(q)
          )
        );
      })
      .sort((a, b) => a.album.localeCompare(b.album));

    // Preserve the New album option.
    if (
      q &&
      ![...map.keys()].some((name) => norm(name) === q) &&
      query.trim() !== activeItem.title
    ) {
      list.push({
        album: query.trim(),
        sub: "New album",
        isNew: true,
      });
    }

    return list;
  }, [albums, arts, activeItem.title, query]);

  const editorTracks = useMemo(
    () => activeItem.tracks.filter((t) => !moved.has(t.key)),
    [activeItem.tracks, moved]
  );
  const picked = useMemo(
    () => editorTracks.filter((t) => selected.has(t.key)).map((t) => t.key),
    [editorTracks, selected]
  );
  const clampedFocus = Math.max(0, Math.min(Math.max(0, slots.length - 1), focusIdx));
  const currentSlot = slots[clampedFocus];

  const slotsRef = useRef(slots);
  slotsRef.current = slots;
  const currentSlotRef = useRef(currentSlot);
  currentSlotRef.current = currentSlot;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const pickedRef = useRef(picked);
  pickedRef.current = picked;

  const wheelSlots = useMemo<WindowSlot[]>(() => {
    if (!slots.length) return [];
    const start = Math.max(0, clampedFocus - WHEEL_WINDOW);
    const end = Math.min(slots.length, clampedFocus + WHEEL_WINDOW + 1);
    const out: WindowSlot[] = [];
    for (let i = start; i < end; i++) out.push({ slot: slots[i], index: i });
    return out;
  }, [slots, clampedFocus]);

  const setWheelGoal = useCallback(
    (next: number) => {
      const max = Math.max(0, slots.length - 1);
      const clamped = Math.max(0, Math.min(max, next));
      wheelGoalRef.current = clamped;
      setFocusIdx(Math.round(clamped));
    },
    [slots.length]
  );

  const toggleTrack = useCallback((key: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);

  const moveTracks = useCallback(
    async (album: string | null, keys: string[]) => {
      if (album !== null) {
        const cleaned = album.trim();
        if (!cleaned || norm(cleaned) === norm(activeItem.title)) return;
        album = cleaned;
      }
      if (busyRef.current || !keys.length || !pRef.current.onSaveAlbum) return;
      busyRef.current = true;
      try {
        await pRef.current.onSaveAlbum(album, lock, keys);
        setMoved((prev) => new Set([...prev, ...keys]));
        setSelected((prev) => {
          const next = new Set(prev);
          keys.forEach((k) => next.delete(k));
          return next;
        });
      } catch (err) {
        console.error("[INSPECT_MOVE] onSaveAlbum threw:", err);
      } finally {
        busyRef.current = false;
      }
    },
    [activeItem.title, lock]
  );

  const startDragTracks = useCallback(
    (key: string, x0: number, y0: number) => {
      const sel = selectedRef.current;
      const pk = pickedRef.current;
      const keys = sel.has(key) && pk.length ? pk : [key];
      let active = false;

      const onMove = (ev: PointerEvent) => {
        if (!active && Math.hypot(ev.clientX - x0, ev.clientY - y0) > 8) active = true;
        if (!active) return;
        setDrag({ keys, x: ev.clientX, y: ev.clientY });
      };

      const onUp = (ev: PointerEvent) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        setDrag(null);
        if (ev.type === "pointercancel") return;
        if (!active) {
          toggleTrack(key);
          return;
        }
        lastDragEndRef.current = performance.now();
        const latestSlots = slotsRef.current;
        const hovered = hoverSlotRef.current;
        const hoveredAlbum =
          hovered !== null && hovered >= 0 && hovered < latestSlots.length
            ? latestSlots[hovered].album
            : hoverAlbumRef.current;
        const targetAlbum = hoveredAlbum ?? currentSlotRef.current?.album ?? null;
        if (!targetAlbum) return;
        if (norm(targetAlbum) === norm(activeItem.title)) return;
        void moveTracks(targetAlbum, keys);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [activeItem.title, moveTracks, toggleTrack]
  );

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
    keepSourceHiddenRef.current = false;
    prevOpenRef.current = null;
    setDisplayItem(null);
    setEditingAlbum(false);
    setPhase("closed");
    pRef.current.onSourceHidden?.(false);
    pRef.current.onPhaseChange?.("closed");
    pRef.current.onClose();
  }, []);

  const handlePlayExitComplete = useCallback(() => {
    closingRef.current = false;
    keepSourceHiddenRef.current = true;
    prevOpenRef.current = null;
    setDisplayItem(null);
    setEditingAlbum(false);
    setPhase("closed");
    pRef.current.onPhaseChange?.("closed");
  }, []);

  const triggerClose = useCallback(() => {
    if (closingRef.current || phase === "closed") return;
    closingRef.current = true;
    keepSourceHiddenRef.current = false;
    setPhase("exit");
    pRef.current.onPhaseChange?.("exit");
    controlRef.current.tuckAndExit();
  }, [phase]);

  const triggerPlay = useCallback(
    (trackIdx = 0) => {
      if (closingRef.current || phase === "closed") return;
      closingRef.current = true;
      keepSourceHiddenRef.current = true;
      setPhase("exit");
      pRef.current.onPhaseChange?.("exit");
      pRef.current.onPlay(trackIdx);
      controlRef.current.playAndExit(trackIdx);
    },
    [phase]
  );

  useEffect(() => {
    if (phase === "closed") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (editingAlbum) {
          setEditingAlbum(false);
          return;
        }
        triggerClose();
      } else if (editingAlbum && e.key === "ArrowDown") {
        e.preventDefault();
        setWheelGoal(Math.round(wheelGoalRef.current) + 1);
      } else if (editingAlbum && e.key === "ArrowUp") {
        e.preventDefault();
        setWheelGoal(Math.round(wheelGoalRef.current) - 1);
      } else if (editingAlbum && e.key === "Enter" && currentSlot && picked.length) {
        e.preventDefault();
        void moveTracks(currentSlot.album, picked);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phase, editingAlbum, triggerClose, setWheelGoal, currentSlot, picked, moveTracks]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el || !displayItem || phase === "closed") return;
    const onWheel = (e: WheelEvent) => {
      const deltaY = e.deltaMode === 1 ? e.deltaY * 32 : e.deltaMode === 2 ? e.deltaY * 240 : e.deltaY;
      if (editingAlbum) {
        if (e.clientX > window.innerWidth * 0.45 || editorTracks.length <= 6) {
          e.preventDefault();
          setWheelGoal(wheelGoalRef.current + deltaY / 160);
          return;
        }
        const maxScroll = Math.max(0, editorTracks.length * ROW_H - LIST_VIEW_H);
        if (maxScroll > 0) {
          e.preventDefault();
          editorScrollRef.current = Math.max(0, Math.min(maxScroll, editorScrollRef.current + deltaY * 1.2));
          setEditorScrollTick((t) => t + 1);
        }
        return;
      }
      const maxScroll = Math.max(0, displayItem.tracks.length * ROW_H - LIST_VIEW_H);
      if (!isBackRef.current || maxScroll <= 0) return;
      e.preventDefault();
      const next = Math.max(0, Math.min(maxScroll, scrollRef.current + deltaY * 1.4));
      if (next !== scrollRef.current) {
        scrollRef.current = next;
        setScrollTick((t) => t + 1);
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [displayItem, phase, editingAlbum, editorTracks.length, setWheelGoal]);

  const isLive = phase !== "closed";
  const overlayClass =
    "insp-overlay" +
    (phase === "enter" || phase === "idle" ? " live" : phase === "exit" ? " closing" : "");

  const metaLine = [
    activeItem.artist || "Unknown artist",
    activeItem.kind === "single" ? "CUT" : `${activeItem.tracks.length} track${activeItem.tracks.length === 1 ? "" : "s"}`,
    activeItem.duration ? fmt(activeItem.duration) : "",
  ]
    .filter(Boolean)
    .join(" · ");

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

      <div ref={topRef} className="insp-top" style={editingAlbum ? { visibility: "hidden" } : undefined}>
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
            if (!isLive || phase === "exit" || drag) return;
            if (performance.now() - lastDragEndRef.current < 180) return;
            if (editingAlbum) setEditingAlbum(false);
            else triggerClose();
          }}
        >
          <InspectScene
            item={activeItem}
            phase={phase}
            openSeq={openSeq}
            origin={origin ?? null}
            getOrigin={getOrigin}
            onSourceHidden={onSourceHidden}
            keepSourceHiddenRef={keepSourceHiddenRef}
            fmt={fmt}
            hasNext={Boolean(p.onPlayTrackNext)}
            hasAdd={Boolean(p.onAddTrackQueue)}
            scrollRef={scrollRef}
            scrollTick={scrollTick}
            lastDragEndRef={lastDragEndRef}
            chrome={chrome}
            controlRef={controlRef}
            onSideChange={handleSideChange}
            onCursorChange={setCursor}
            onPlayTrack={triggerPlay}
            onPlayTrackNext={p.onPlayTrackNext}
            onAddTrackQueue={p.onAddTrackQueue}
            onEnterComplete={handleEnterComplete}
            onExitComplete={handleExitComplete}
            onPlayExitComplete={handlePlayExitComplete}
            editingAlbum={editingAlbum}
            editorTracks={editorTracks}
            editorSelected={selected}
            editorMoved={moved}
            editorScrollRef={editorScrollRef}
            editorScrollTick={editorScrollTick}
            wheelSlots={wheelSlots}
            focusIdx={clampedFocus}
            wheelGoalRef={wheelGoalRef}
            hoverAlbumRef={hoverAlbumRef}
            onToggleTrack={toggleTrack}
            onSelectFocus={setWheelGoal}
            onHoverSlotChange={(idx) => {
              hoverSlotRef.current = idx;
            }}
            onStartDragTracks={startDragTracks}
          />
        </Canvas>
      </div>

      {editingAlbum && displayItem && p.onSaveAlbum ? (
        <div className="ae open" style={{ background: "transparent", pointerEvents: "none" }}>
          <div className="ae-hud-top">
            <div className="ae-heading">
              <span className="ae-tag">ALBUM EDITOR</span>
              <strong>{displayItem.title}</strong>
            </div>
            <div className="ae-search-wrap">
              <input
                type="search"
                className="ae-search"
                value={query}
                placeholder="Search or create album..."
                aria-label="Search or create album"
                onChange={(e) => {
                  setQuery(e.target.value);
                  wheelGoalRef.current = 0;
                  setFocusIdx(0);
                }}
              />
              <Button onClick={() => setEditingAlbum(false)}>Done</Button>
            </div>
          </div>

          <div className="ae-hud-bottom">
            <div className="ae-sel-actions">
              <Button
                onClick={() =>
                  setSelected(
                    picked.length === editorTracks.length
                      ? new Set()
                      : new Set(editorTracks.map((t) => t.key))
                  )
                }
              >
                {picked.length && picked.length === editorTracks.length ? "Clear" : "Select all"}
              </Button>
              {displayItem.kind === "release" && (
                <Button disabled={!picked.length} onClick={() => void moveTracks(null, picked)}>
                  Take off album
                </Button>
              )}
              <label className={"ae-lock" + (lock ? " on" : "")}>
                <input type="checkbox" checked={lock} onChange={(e) => setLock(e.target.checked)} />
                Lock song
              </label>
            </div>

            <div className="ae-target-bar">
              <Button
                variant="go"
                disabled={!currentSlot || !picked.length || norm(currentSlot.album) === norm(activeItem.title)}
                onClick={() => currentSlot && void moveTracks(currentSlot.album, picked)}
              >
                {picked.length ? `Move ${picked.length}` : "Select tracks"}
              </Button>
            </div>
          </div>

          {drag && (
            <div className="ae-ghost" style={{ left: drag.x, top: drag.y } as CSSProperties}>
              <i />
              <span>
                {drag.keys.length === 1
                  ? displayItem.tracks.find((t) => t.key === drag.keys[0])?.title
                  : `${drag.keys.length} songs`}
              </span>
            </div>
          )}
        </div>
      ) : (
        <div ref={dockRef} className="insp-dock">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", gap: 16, width: "100%" }}>
            <div ref={infoRef} className="insp-info">
              <p className="insp-title">{activeItem.title}</p>
              <p className="insp-sub">{metaLine}</p>
            </div>

            <div ref={barRef} className="insp-bar">
              <button className="insp-btn insp-btn-play" onClick={() => triggerPlay(0)}>
                Play
              </button>

              {activeItem.source === "library" && p.onSaveAlbum && (
                <button
                  className="insp-btn"
                  onClick={() => {
                    setSelected(new Set());
                    setMoved(new Set());
                    setQuery("");
                    setFocusIdx(0);
                    wheelGoalRef.current = 0;
                    hoverSlotRef.current = null;
                    hoverAlbumRef.current = null;
                    editorScrollRef.current = 0;
                    setEditingAlbum(true);
                  }}
                >
                  Move songs
                </button>
              )}
              {activeItem.source === "library" && activeItem.inQueue && (
                <span className="insp-status">
                  <i />
                  In queue
                </span>
              )}
              {activeItem.source === "library" && !activeItem.inQueue && p.onPlayNext && (
                <button className="insp-btn" onClick={() => pRef.current.onPlayNext?.()}>
                  Play next
                </button>
              )}
              {activeItem.source === "library" && !activeItem.inQueue && p.onAddQueue && (
                <button className="insp-btn" onClick={() => pRef.current.onAddQueue?.()}>
                  + Queue
                </button>
              )}
              {activeItem.source === "queue" && !activeItem.isCurrent && p.onRemove && (
                <button className="insp-btn insp-btn-danger" onClick={() => pRef.current.onRemove?.()}>
                  Remove
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
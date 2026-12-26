import { Canvas, useFrame, useThree } from "@react-three/fiber";
import type { ThreeEvent } from "@react-three/fiber";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import * as THREE from "three";
import type { InspectOrigin } from "../inspect/Inspect";
import { CrateSleeveMesh, NO_RAYCAST } from "../components/jacket3d";
import { drawCroppedArt, easeInOutCubic, easeOutCubic, registerImage } from "../lib/media";
import { LibraryBar } from "./LibraryBar";
import { computeGridLayout, SLEEVE_SIZE, SLEEVE_GAP } from "./layout";
import type { LibraryRelease, SleeveSlot, SortKey } from "./types";

const IS_LINUX = /Linux/i.test(navigator.userAgent) && !/Android/i.test(navigator.userAgent);

const CARD_T = 1.0;
const CAVITY = 2.0;
const WALL_W = 2.0;
const THICK = CARD_T * 2 + CAVITY;
const DISC_THICK = 1.2;
const DISC_R = SLEEVE_SIZE * 0.45;
const DISC_BASE_X = -2;
const DISC_PEEK = 48;
const FLOOR_Z = -(THICK / 2) - 0.05;
const GRID_TILES = 16;
const CAM_FOV = 28;
const CAM_SWAY = 0.25;

const SLEEVE_STAGGER = 0.055;
const SLEEVE_FLY_DUR = 0.55;
const GRID_FADE_START = 0.42;
const GRID_FADE_DUR = 0.42;

type SleeveMotion = {
  x: number;
  y: number;
  z: number;
  rotX: number;
  rotY: number;
  scale: number;
  peek: number;
};

type PortalDrag = {
  release: LibraryRelease;
  x: number;
  y: number;
  overQueue: boolean;
};

type DragState = {
  key: string | null;
  release: LibraryRelease | null;
  startX: number;
  startY: number;
  dragging: boolean;
  autoOpenedQueue: boolean;
};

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

function makeGridTex() {
  const step = SLEEVE_SIZE + SLEEVE_GAP;
  const c = document.createElement("canvas");
  c.width = c.height = step;
  const g = c.getContext("2d")!;
  g.clearRect(0, 0, step, step);

  g.strokeStyle = "rgba(23, 23, 22, 0.055)";
  g.lineWidth = 1;
  g.strokeRect(0.5, 0.5, step - 1, step - 1);

  g.strokeStyle = "rgba(23, 23, 22, 0.24)";
  g.lineWidth = 1.2;
  g.beginPath();
  g.moveTo(0, 10);
  g.lineTo(0, 0);
  g.lineTo(10, 0);
  g.stroke();

  const t = new THREE.CanvasTexture(c);
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(GRID_TILES, GRID_TILES);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function SlotLabel({
  index,
  release,
  x,
  y,
  visible,
}: {
  index: number;
  release: LibraryRelease;
  x: number;
  y: number;
  visible: boolean;
}) {
  const step = SLEEVE_SIZE + SLEEVE_GAP;
  const canvas = useMemo(() => document.createElement("canvas"), []);
  const tex = useMemo(() => {
    const t = new THREE.CanvasTexture(canvas);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    return t;
  }, [canvas]);

  useEffect(() => () => tex.dispose(), [tex]);

  useEffect(() => {
    const S = 2;
    canvas.width = step * S;
    canvas.height = step * S;
    const g = canvas.getContext("2d")!;
    g.setTransform(S, 0, 0, S, 0, 0);
    g.clearRect(0, 0, step, step);

    const pad = SLEEVE_GAP / 2;
    const idxStr = String(index + 1).padStart(2, "0");

    g.fillStyle = "rgba(23, 23, 22, 0.42)";
    g.font = "600 10px 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace";
    g.textBaseline = "bottom";
    g.fillText(idxStr, pad, pad - 8);

    const capY = pad + SLEEVE_SIZE + 14;
    g.textBaseline = "top";
    g.fillStyle = "rgba(23, 23, 22, 0.85)";
    g.font = "600 11px 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace";
    const title = release.title.length > 28 ? release.title.slice(0, 27) + "…" : release.title;
    g.fillText(title.toUpperCase(), pad, capY);

    g.fillStyle = "rgba(23, 23, 22, 0.48)";
    g.font = "400 10px 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace";
    const artist = release.artist.length > 30 ? release.artist.slice(0, 29) + "…" : release.artist;
    g.fillText(artist, pad, capY + 14);

    tex.needsUpdate = true;
  }, [canvas, tex, step, index, release.title, release.artist]);

  if (!visible) return null;

  return (
    <mesh position={[x, y, FLOOR_Z + 0.15]} raycast={NO_RAYCAST}>
      <planeGeometry args={[step, step]} />
      <meshBasicMaterial map={tex} transparent depthWrite={false} />
    </mesh>
  );
}

function ExpanseSleeve({
  slot,
  hovered,
  hidden,
  grooveTex,
  onGroupRef,
  onDiscRef,
  onHover,
  onPointerTilt,
  onDragStart,
  onClick,
}: {
  slot: SleeveSlot;
  hovered: boolean;
  hidden: boolean;
  grooveTex: THREE.Texture;
  onGroupRef: (el: THREE.Group | null) => void;
  onDiscRef: (el: THREE.Mesh | null) => void;
  onHover: (key: string | null) => void;
  onPointerTilt: (key: string, nx: number, ny: number) => void;
  onDragStart: (release: LibraryRelease, clientX: number, clientY: number) => void;
  onClick: (slot: SleeveSlot) => void;
}) {
  const { invalidate } = useThree();
  const { release } = slot;
  const [img, setImg] = useState<HTMLImageElement | null>(null);

  useEffect(() => {
    const url = release.coverUrl;
    if (!url) {
      setImg(null);
      return;
    }
    let dead = false;
    const el = new Image();
    if (
      !url.startsWith("blob:") &&
      !url.startsWith("data:") &&
      !url.startsWith("asset:") &&
      !url.startsWith("http://asset.localhost")
    ) {
      el.crossOrigin = "anonymous";
    }
    el.onload = () => {
      if (!dead) {
        registerImage(url, el);
        setImg(el);
      }
    };
    el.src = url;
    return () => { dead = true; };
  }, [release.coverUrl]);

  const coverCanvas = useMemo(() => document.createElement("canvas"), []);
  const coverTex = useMemo(() => {
    const t = new THREE.CanvasTexture(coverCanvas);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    return t;
  }, [coverCanvas]);

  useEffect(() => () => coverTex.dispose(), [coverTex]);

  useEffect(() => {
    const S = 2;
    coverCanvas.width = SLEEVE_SIZE * S;
    coverCanvas.height = SLEEVE_SIZE * S;
    const g = coverCanvas.getContext("2d")!;
    g.setTransform(S, 0, 0, S, 0, 0);
    drawCroppedArt(g, img, release.title, SLEEVE_SIZE, {
      font: "'Helvetica Neue', Helvetica, Arial, sans-serif",
      alpha: 0.16,
    });
    g.strokeStyle = hovered ? "#171716" : "rgba(23,23,22,0.28)";
    g.lineWidth = hovered ? 3 : 1.5;
    const inset = g.lineWidth / 2;
    g.strokeRect(inset, inset, SLEEVE_SIZE - g.lineWidth, SLEEVE_SIZE - g.lineWidth);
    coverTex.needsUpdate = true;
    invalidate();
  }, [coverCanvas, coverTex, img, release.title, hovered, invalidate]);

  return (
    <group
      ref={onGroupRef}
      visible={!hidden}
      onPointerOver={(e: ThreeEvent<PointerEvent>) => {
        e.stopPropagation();
        if (slot.matched) onHover(release.key);
      }}
      onPointerMove={(e: ThreeEvent<PointerEvent>) => {
        if (!slot.matched || !e.uv) return;
        e.stopPropagation();
        onPointerTilt(release.key, (e.uv.x - 0.5) * 2, (e.uv.y - 0.5) * 2);
      }}
      onPointerOut={() => onHover(null)}
      onPointerDown={(e: ThreeEvent<PointerEvent>) => {
        if (e.button !== 0 || !slot.matched) return;
        e.stopPropagation();
        onDragStart(slot.release, e.clientX, e.clientY);
      }}
      onClick={(e: ThreeEvent<MouseEvent>) => {
        e.stopPropagation();
        if (slot.matched) onClick(slot);
      }}
    >
      <CrateSleeveMesh
        w={SLEEVE_SIZE}
        h={SLEEVE_SIZE}
        cardT={CARD_T}
        cavity={CAVITY}
        wallW={WALL_W}
        discR={DISC_R}
        discT={DISC_THICK}
        discBaseX={DISC_BASE_X}
        edgeColor={hovered ? "#171716" : "#bcbab4"}
        backColor="#ecebe6"
        innerColor="#2f2f2c"
        coverTex={coverTex}
        grooveTex={grooveTex}
        isDiscHidden={hidden}
        onDiscRef={onDiscRef}
      />
    </group>
  );
}

function ExpanseScene({
  slots,
  scrollRef,
  targetScrollRef,
  mouseRef,
  hoveredKey,
  inspectedKey,
  hideInspected,
  queueOpen,
  inView,
  draggedKey,
  onPortalDrag,
  onToggleQueue,
  onDropToQueue,
  onSetHover,
  onInspect,
  originGetterRef,
}: {
  slots: SleeveSlot[];
  scrollRef: React.MutableRefObject<{ x: number; y: number }>;
  targetScrollRef: React.MutableRefObject<{ x: number; y: number }>;
  mouseRef: React.MutableRefObject<{ nx: number; ny: number }>;
  hoveredKey: string | null;
  inspectedKey: string | null;
  hideInspected: boolean;
  queueOpen: boolean;
  inView: boolean;
  draggedKey: string | null;
  onPortalDrag: (d: PortalDrag | null) => void;
  onToggleQueue: () => void;
  onDropToQueue?: (release: LibraryRelease) => void;
  onSetHover: (key: string | null) => void;
  onInspect: (slot: SleeveSlot, origin?: InspectOrigin) => void;
  originGetterRef?: React.MutableRefObject<((key: string) => InspectOrigin | null) | null>;
}) {
  const { size, camera, gl, scene } = useThree();
  const groupRefs = useRef(new Map<string, THREE.Group | null>());
  const discRefs = useRef(new Map<string, THREE.Mesh | null>());
  const motionMap = useRef(new Map<string, SleeveMotion>());
  const gridMatRef = useRef<THREE.MeshBasicMaterial | null>(null);
  const landingRef = useRef(new Set<string>());
  const tiltRef = useRef<{ key: string | null; nx: number; ny: number }>({ key: null, nx: 0, ny: 0 });
  const enterClock = useRef(0);
  const prevInView = useRef(false);
  const suppressClickRef = useRef(0);
  const dragRef = useRef<DragState>({
    key: null,
    release: null,
    startX: 0,
    startY: 0,
    dragging: false,
    autoOpenedQueue: false,
  });
  const lightRef = useRef<THREE.DirectionalLight | null>(null);
  const grooveTex = useMemo(makeGrooveTex, []);
  const gridTex = useMemo(makeGridTex, []);
  const tmpC = useMemo(() => new THREE.Vector3(), []);
  const tmpE = useMemo(() => new THREE.Vector3(), []);

  useEffect(() => {
    const light = lightRef.current;
    if (!light) return;
    scene.add(light.target);
    return () => { scene.remove(light.target); };
  }, [scene]);

  useEffect(() => () => {
    grooveTex.dispose();
    gridTex.dispose();
  }, [grooveTex, gridTex]);

  const camZ = useMemo(
    () => (size.height / 2) / Math.tan(THREE.MathUtils.degToRad(CAM_FOV / 2)),
    [size.height]
  );

  useEffect(() => {
    camera.position.z = camZ;
    camera.updateProjectionMatrix();
  }, [camera, camZ]);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d.key || !d.release) return;
      const dist = Math.hypot(e.clientX - d.startX, e.clientY - d.startY);
      if (dist >= 6 && !d.dragging) {
        d.dragging = true;
        document.body.dataset.libDragging = "1";
      }

      if (d.dragging) {
        const overQueue = e.clientX >= size.width - 316;
        const nearRight = e.clientX >= size.width - 140;
        if (nearRight && !queueOpen && !d.autoOpenedQueue) {
          d.autoOpenedQueue = true;
          onToggleQueue();
        }
        onPortalDrag({
          release: d.release,
          x: e.clientX,
          y: e.clientY,
          overQueue,
        });
      }
    };

    const onUp = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d.key) return;
      const wasDragging = d.dragging;
      const release = d.release;
      const overQueue = e.clientX >= size.width - 316;

      if (wasDragging) {
        suppressClickRef.current = performance.now();
        document.body.dataset.libDragging = "0";
        if (release) {
          const m = motionMap.current.get(release.key);
          if (m) {
            m.scale = 0.001;
            m.z = -30;
          }
          landingRef.current.add(release.key);
        }
        if (overQueue && release && onDropToQueue) {
          onDropToQueue(release);
        }
      }

      d.key = null;
      d.release = null;
      d.dragging = false;
      d.autoOpenedQueue = false;
      onPortalDrag(null);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      document.body.dataset.libDragging = "0";
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [size.width, queueOpen, onToggleQueue, onDropToQueue, onPortalDrag]);

  const toWorld = useCallback(
    (slot: SleeveSlot) => ({
      x: slot.x + SLEEVE_SIZE / 2 - size.width / 2,
      y: size.height / 2 - (slot.y + SLEEVE_SIZE / 2),
    }),
    [size.width, size.height]
  );

  const step = SLEEVE_SIZE + SLEEVE_GAP;
  const gridOrigin = useMemo(() => {
    if (!slots.length) return { x: 0, y: 0 };
    const c = toWorld(slots[0]);
    return { x: c.x + step / 2, y: c.y + step / 2 };
  }, [slots, toWorld, step]);

  const measureOrigin = useCallback(
    (key: string): InspectOrigin | undefined => {
      const grp = groupRefs.current.get(key);
      if (!grp) return undefined;
      const rect = gl.domElement.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return undefined;

      grp.updateWorldMatrix(true, false);
      camera.updateMatrixWorld();

      tmpC.set(0, 0, THICK / 2).applyMatrix4(grp.matrixWorld).project(camera);
      tmpE.set(SLEEVE_SIZE / 2, 0, THICK / 2).applyMatrix4(grp.matrixWorld).project(camera);

      const x = rect.left + (tmpC.x * 0.5 + 0.5) * rect.width;
      const y = rect.top + (-tmpC.y * 0.5 + 0.5) * rect.height;
      const edgeX = rect.left + (tmpE.x * 0.5 + 0.5) * rect.width;

      return {
        x,
        y,
        size: Math.max(40, Math.abs(edgeX - x) * 2),
        rotX: 0,
        light: lightRef.current
          ? {
              x: lightRef.current.position.x - lightRef.current.target.position.x,
              y: lightRef.current.position.y - lightRef.current.target.position.y,
              ambient: 1.45,
            }
          : undefined,
        vpX: rect.left + rect.width / 2,
        vpY: rect.top + rect.height / 2,
      };
    },
    [gl, camera, tmpC, tmpE]
  );

  useEffect(() => {
    if (!originGetterRef) return;
    originGetterRef.current = (key: string) => measureOrigin(key) ?? null;
    return () => { originGetterRef.current = null; };
  }, [originGetterRef, measureOrigin]);

  useFrame((_, dtRaw) => {
    const dt = Math.min(dtRaw, 0.05);
    const k = Math.min(1, dt * 11);
    const { nx: mx, ny: my } = mouseRef.current;

    const scrollK = 1 - Math.exp(-10 * dt);
    scrollRef.current.x += (targetScrollRef.current.x - scrollRef.current.x) * scrollK;
    scrollRef.current.y += (targetScrollRef.current.y - scrollRef.current.y) * scrollK;

    if (inView && !prevInView.current) {
      enterClock.current = 0;
    }
    prevInView.current = inView;

    if (inView) {
      enterClock.current = Math.min(enterClock.current + dt, 10);
    } else {
      enterClock.current = 0;
    }

    const tEnter = enterClock.current;

    if (gridMatRef.current) {
      const gProg = Math.min(1, Math.max(0, (tEnter - GRID_FADE_START) / GRID_FADE_DUR));
      gridMatRef.current.opacity = inView ? easeInOutCubic(gProg) * 0.95 : 0;
    }

    const targetCamX = scrollRef.current.x + mx * 38 * CAM_SWAY;
    const targetCamY = -scrollRef.current.y - my * 28 * CAM_SWAY;
    const targetCamZ = camZ;
    camera.position.x += (targetCamX - camera.position.x) * Math.min(1, dt * 12);
    camera.position.y += (targetCamY - camera.position.y) * Math.min(1, dt * 12);
    camera.position.z += (targetCamZ - camera.position.z) * Math.min(1, dt * 12);
    camera.lookAt(
      scrollRef.current.x + mx * 10 * CAM_SWAY,
      -scrollRef.current.y - my * 8 * CAM_SWAY,
      0
    );

    if (lightRef.current) {
      const lx = scrollRef.current.x - 240 - mx * 160;
      const ly = -scrollRef.current.y + 120 - my * 140;
      lightRef.current.position.x += (lx - lightRef.current.position.x) * Math.min(1, dt * 10);
      lightRef.current.position.y += (ly - lightRef.current.position.y) * Math.min(1, dt * 10);
      lightRef.current.target.position.set(scrollRef.current.x, -scrollRef.current.y, 0);
      lightRef.current.target.updateMatrixWorld();
    }

    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i];
      const { release, matched } = slot;
      const target = toWorld(slot);
      let m = motionMap.current.get(release.key);
      if (!m) {
        m = { x: target.x, y: target.y - 260, z: 180, rotX: 0.45, rotY: 0, scale: 0.001, peek: 0 };
        motionMap.current.set(release.key, m);
      }

      const isBeingDragged = draggedKey === release.key;
      const delay = Math.min(i, 12) * SLEEVE_STAGGER;
      const flyP = inView ? Math.min(1, Math.max(0, (tEnter - delay) / SLEEVE_FLY_DUR)) : 0;
      const flyK = easeOutCubic(flyP);

      const isHov = hoveredKey === release.key && matched && !isBeingDragged;
      const baseZ = matched ? (isHov ? 32 : 10) : -60;
      const goalZ = baseZ + (1 - flyK) * 180;
      const goalY = target.y - (1 - flyK) * 180;
      const goalScale = matched ? (isHov ? 1.04 : 1) * (0.2 + 0.8 * flyK) : 0.001;
      const goalPeek = isHov ? DISC_PEEK : 0;

      const tActive = isHov && tiltRef.current.key === release.key;
      const goalRotX = tActive
        ? -tiltRef.current.ny * 0.14
        : 0.03 + my * 0.055 + (1 - flyK) * 0.35;
      const goalRotY = tActive ? tiltRef.current.nx * 0.14 : mx * 0.055;

      m.x += (target.x - m.x) * k;
      m.y += (goalY - m.y) * k;
      const isAway = hideInspected && inspectedKey === release.key;
      if (isAway) {
        landingRef.current.add(release.key);
        m.z = 0;
      } else {
        const landing = landingRef.current.has(release.key);
        m.z += (goalZ - m.z) * (landing ? Math.min(1, dt * 6) : k);
        if (landing && Math.abs(goalZ - m.z) < 0.25) landingRef.current.delete(release.key);
      }
      m.rotX += (goalRotX - m.rotX) * Math.min(1, dt * 10);
      m.rotY += (goalRotY - m.rotY) * Math.min(1, dt * 10);
      m.scale += (goalScale - m.scale) * Math.min(1, dt * 12);
      m.peek += (goalPeek - m.peek) * Math.min(1, dt * 14);

      const grp = groupRefs.current.get(release.key);
      if (grp) {
        grp.visible = !isBeingDragged && !(hideInspected && inspectedKey === release.key) && m.scale > 0.02 && flyP > 0;
        grp.position.set(m.x, m.y, m.z);
        grp.rotation.set(m.rotX, m.rotY, 0);
        grp.scale.setScalar(m.scale);
      }

      const dm = discRefs.current.get(release.key);
      if (dm) dm.position.set(DISC_BASE_X + m.peek, 0, 0);
    }
  });

  return (
    <>
      <color attach="background" args={["#e8e7e3"]} />
      <ambientLight intensity={1.45} />
      <directionalLight
        ref={lightRef}
        position={[-240, 120, 680]}
        intensity={2.15}
        castShadow
        shadow-mapSize={[1024, 1024]}
        shadow-radius={4}
        shadow-camera-left={-1200}
        shadow-camera-right={1200}
        shadow-camera-top={900}
        shadow-camera-bottom={-900}
        shadow-camera-near={100}
        shadow-camera-far={1600}
        shadow-bias={-0.0004}
        shadow-normalBias={1}
      />
      <directionalLight position={[260, -120, 260]} intensity={0.42} />

      <mesh position={[0, 0, FLOOR_Z - 1]} raycast={NO_RAYCAST}>
        <planeGeometry args={[10000, 10000]} />
        <meshBasicMaterial color="#e8e7e3" />
      </mesh>
      <mesh position={[gridOrigin.x, gridOrigin.y, FLOOR_Z - 0.5]} raycast={NO_RAYCAST}>
        <planeGeometry args={[step * GRID_TILES, step * GRID_TILES]} />
        <meshBasicMaterial ref={gridMatRef} map={gridTex} transparent opacity={0} depthWrite={false} />
      </mesh>
      <mesh position={[0, 0, FLOOR_Z]} receiveShadow raycast={NO_RAYCAST}>
        <planeGeometry args={[10000, 10000]} />
        <shadowMaterial transparent opacity={0.18} depthWrite={false} />
      </mesh>

      {slots.map((slot) => {
        const w = toWorld(slot);
        return (
          <SlotLabel
            key={`lbl:${slot.release.key}`}
            index={slot.index}
            release={slot.release}
            x={w.x}
            y={w.y}
            visible={slot.matched && inView}
          />
        );
      })}

      {slots.map((slot) => (
        <ExpanseSleeve
          key={slot.release.key}
          slot={slot}
          hovered={hoveredKey === slot.release.key}
          hidden={draggedKey === slot.release.key || (hideInspected && inspectedKey === slot.release.key)}
          grooveTex={grooveTex}
          onGroupRef={(el) => groupRefs.current.set(slot.release.key, el)}
          onDiscRef={(el) => discRefs.current.set(slot.release.key, el)}
          onHover={(k) => {
            if (!k) tiltRef.current.key = null;
            onSetHover(k);
          }}
          onPointerTilt={(key, nx, ny) => {
            tiltRef.current = { key, nx, ny };
          }}
          onDragStart={(release, clientX, clientY) => {
            dragRef.current = {
              key: release.key,
              release,
              startX: clientX,
              startY: clientY,
              dragging: false,
              autoOpenedQueue: false,
            };
          }}
          onClick={(s) => {
            if (dragRef.current.dragging || performance.now() - suppressClickRef.current < 220) return;
            onInspect(s, measureOrigin(s.release.key));
          }}
        />
      ))}
    </>
  );
}

export interface LibraryProps {
  releases: LibraryRelease[];
  queueOpen: boolean;
  inView?: boolean;
  paused?: boolean;
  inspectedKey?: string | null;
  hideInspected?: boolean;
  originGetterRef?: React.MutableRefObject<((key: string) => InspectOrigin | null) | null>;
  onToggleQueue: () => void;
  onDropToQueue?: (release: LibraryRelease) => void;
  onClose: () => void;
  pressLabel: string;
  onOpenPress: () => void;
  onInspect: (release: LibraryRelease, origin?: InspectOrigin) => void;
}

export default function Library({
  releases,
  queueOpen,
  inView = true,
  paused = false,
  inspectedKey = null,
  hideInspected = true,
  originGetterRef,
  onToggleQueue,
  onDropToQueue,
  onClose,
  pressLabel,
  onOpenPress,
  onInspect,
}: LibraryProps) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortKey>("artist");
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [panning, setPanning] = useState(false);
  const [portalDrag, setPortalDrag] = useState<PortalDrag | null>(null);
  const [viewport, setViewport] = useState({
    w: typeof window !== "undefined" ? window.innerWidth : 1280,
    h: typeof window !== "undefined" ? window.innerHeight : 720,
  });

  const scrollRef = useRef({ x: 0, y: 0 });
  const targetScrollRef = useRef({ x: 0, y: 0 });
  const mouseRef = useRef({ nx: 0, ny: 0 });
  const panRef = useRef<{ active: boolean; lastX: number; lastY: number }>({
    active: false,
    lastX: 0,
    lastY: 0,
  });

  useEffect(() => {
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    const onMove = (e: PointerEvent) => {
      mouseRef.current.nx = (e.clientX / Math.max(1, window.innerWidth) - 0.5) * 2;
      mouseRef.current.ny = (e.clientY / Math.max(1, window.innerHeight) - 0.5) * 2;

      if (panRef.current.active) {
        const dx = e.clientX - panRef.current.lastX;
        const dy = e.clientY - panRef.current.lastY;
        panRef.current.lastX = e.clientX;
        panRef.current.lastY = e.clientY;
        targetScrollRef.current.x -= dx;
        targetScrollRef.current.y -= dy;
      }
    };
    const onUp = () => {
      if (panRef.current.active) {
        panRef.current.active = false;
        setPanning(false);
      }
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("pointermove", onMove, { passive: true });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, []);

  const { slots, height } = useMemo(
    () => computeGridLayout(releases, query, sort, viewport.w, viewport.h),
    [releases, query, sort, viewport.w, viewport.h]
  );

  const matchCount = useMemo(() => slots.filter((s) => s.matched).length, [slots]);

  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      if (inspectedKey) return;
      if (e.shiftKey) {
        targetScrollRef.current.x += e.deltaY !== 0 ? e.deltaY : e.deltaX;
        return;
      }
      const maxScroll = Math.max(0, height - viewport.h);
      targetScrollRef.current.y = Math.max(0, Math.min(maxScroll, targetScrollRef.current.y + e.deltaY));
      if (Math.abs(e.deltaX) > 0) {
        targetScrollRef.current.x += e.deltaX;
      }
    };
    window.addEventListener("wheel", onWheel, { passive: true });
    return () => window.removeEventListener("wheel", onWheel);
  }, [height, viewport.h, inspectedKey]);

  return (
    <div className="lib-shell">
      <LibraryBar
        query={query}
        onQueryChange={(q) => {
          setQuery(q);
          scrollRef.current.x = 0;
          scrollRef.current.y = 0;
          targetScrollRef.current.x = 0;
          targetScrollRef.current.y = 0;
        }}
        sort={sort}
        onSortChange={setSort}
        matchCount={matchCount}
        totalCount={releases.length}
        queueOpen={queueOpen}
        onToggleQueue={onToggleQueue}
        onClose={onClose}
        pressLabel={pressLabel}
        onOpenPress={onOpenPress}
      />

      <div
        className="lib-canvas"
        style={{ cursor: panning || portalDrag ? "grabbing" : hoveredKey ? "grab" : "default" }}
        onMouseDown={(e) => {
          if (e.button === 1 && !inspectedKey) {
            e.preventDefault();
            panRef.current = { active: true, lastX: e.clientX, lastY: e.clientY };
            setPanning(true);
          }
        }}
        onAuxClick={(e) => {
          if (e.button === 1) e.preventDefault();
        }}
      >
        <Canvas
          flat
          shadows="percentage"
          dpr={[1, 2]}
          frameloop={!IS_LINUX || (inView && !paused) ? "always" : "demand"}
          gl={{ preserveDrawingBuffer: true }}
          camera={{ fov: CAM_FOV, position: [0, 0, 1400], near: 10, far: 4000 }}
        >
          <ExpanseScene
            slots={slots}
            scrollRef={scrollRef}
            targetScrollRef={targetScrollRef}
            mouseRef={mouseRef}
            hoveredKey={hoveredKey}
            inspectedKey={inspectedKey}
            hideInspected={hideInspected}
            queueOpen={queueOpen}
            inView={inView}
            draggedKey={portalDrag?.release.key ?? null}
            onPortalDrag={setPortalDrag}
            onToggleQueue={onToggleQueue}
            onDropToQueue={onDropToQueue}
            onSetHover={setHoveredKey}
            onInspect={(slot, origin) => onInspect(slot.release, origin)}
            originGetterRef={originGetterRef}
          />
        </Canvas>
      </div>

      {portalDrag &&
        createPortal(
          <div
            style={{
              position: "fixed",
              left: portalDrag.x - 90,
              top: portalDrag.y - 90,
              width: 180,
              height: 180,
              zIndex: 90,
              pointerEvents: "none",
              background: "#dcdbd6",
              border: portalDrag.overQueue ? "2px solid #ff4f1f" : "1px solid rgba(23,23,22,0.28)",
              boxShadow: "12px 14px 28px rgba(23,23,22,0.28)",
              transform: portalDrag.overQueue ? "scale(0.88) rotate(-2deg)" : "scale(1) rotate(-3deg)",
              transition: "transform 0.12s ease, border-color 0.12s ease",
              overflow: "hidden",
              display: "grid",
              placeItems: "center",
            }}
          >
            {portalDrag.release.coverUrl ? (
              <img
                src={portalDrag.release.coverUrl}
                alt=""
                style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
              />
            ) : (
              <span style={{ fontSize: 11, fontWeight: 700, padding: 12, textAlign: "center" }}>
                {portalDrag.release.title}
              </span>
            )}
          </div>,
          document.body
        )}
    </div>
  );
}
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import type { ThreeEvent } from "@react-three/fiber";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import * as THREE from "three";
import type { InspectOrigin } from "../inspect/Inspect";
import { CrateSleeveMesh, NO_RAYCAST } from "../components/jacket3d";
import { drawCroppedArt, easeInOutCubic, easeOutCubic, registerImage } from "../lib/media";
import { LibraryBar } from "./LibraryBar";
import { computeGridLayout, SLEEVE_SIZE, SLEEVE_GAP } from "./layout";
import type { LibraryRelease, SleeveSlot, SortKey } from "./types";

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

const STEP = SLEEVE_SIZE + SLEEVE_GAP;
const CULL_MARGIN = STEP * 2.5;
const CULL_STEP = STEP;
const TEX_CACHE_MAX = 1500;
const TEX_BUILD_BUDGET = 4;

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

type BuildTask = () => void;

// Separate queues so cover art gets priority without starving labels
const coverBuildQueue: BuildTask[] = [];
const labelBuildQueue: BuildTask[] = [];
const texBuildKeys = new Set<string>();

function clearTexBuildQueues() {
  coverBuildQueue.length = 0;
  labelBuildQueue.length = 0;
  texBuildKeys.clear();
}

function enqueueTexBuild(id: string, kind: "cover" | "label", task: BuildTask, priority = false): () => void {
  if (texBuildKeys.has(id)) return () => {};
  texBuildKeys.add(id);
  const queue = kind === "cover" ? coverBuildQueue : labelBuildQueue;
  let cancelled = false;
  const wrapped = () => {
    texBuildKeys.delete(id);
    if (!cancelled) task();
  };
  if (priority) queue.unshift(wrapped);
  else queue.push(wrapped);

  return () => {
    cancelled = true;
    texBuildKeys.delete(id);
  };
}

function drainTexBuildQueue(budget: number): boolean {
  let count = 0;
  // Let at least 1 label through if pending so titles/artists don't starve behind covers
  if (count < budget && labelBuildQueue.length > 0 && coverBuildQueue.length > 0) {
    const labelTask = labelBuildQueue.shift();
    if (labelTask) {
      labelTask();
      count++;
    }
  }
  while (count < budget && (coverBuildQueue.length > 0 || labelBuildQueue.length > 0)) {
    const task = coverBuildQueue.shift() ?? labelBuildQueue.shift();
    if (task) {
      task();
      count++;
    }
  }
  return coverBuildQueue.length > 0 || labelBuildQueue.length > 0;
}

function touchCache<V extends THREE.Texture>(map: Map<string, V>, key: string, val: V) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  if (map.size > TEX_CACHE_MAX) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.get(oldestKey)?.dispose();
      map.delete(oldestKey);
    }
  }
}

const labelTexCache = new Map<string, THREE.CanvasTexture>();
const coverTexCache = new Map<string, THREE.CanvasTexture>();
const imageCache = new Map<string, HTMLImageElement>();
const inflightImages = new Map<string, Promise<HTMLImageElement | null>>();

const BLANK_TEX = (() => {
  const data = new Uint8Array([220, 219, 214, 255]);
  const t = new THREE.DataTexture(data, 1, 1);
  t.colorSpace = THREE.SRGBColorSpace;
  t.needsUpdate = true;
  return t;
})();

function loadDecodedImage(url: string): Promise<HTMLImageElement | null> {
  const cached = imageCache.get(url);
  if (cached) return Promise.resolve(cached);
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
      imageCache.set(url, el);
      registerImage(url, el);
      resolve(el);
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

function getLabelCacheKey(index: number, title: string, artist: string) {
  return `${index}:${title}:${artist}`;
}

function getOrCreateLabelTex(index: number, title: string, artist: string): THREE.CanvasTexture {
  const cacheKey = getLabelCacheKey(index, title, artist);
  const existing = labelTexCache.get(cacheKey);
  if (existing) {
    touchCache(labelTexCache, cacheKey, existing);
    return existing;
  }

  const S = 1.25;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(STEP * S);
  canvas.height = Math.round(STEP * S);
  const g = canvas.getContext("2d")!;
  g.setTransform(S, 0, 0, S, 0, 0);
  g.clearRect(0, 0, STEP, STEP);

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
  const t = title.length > 28 ? title.slice(0, 27) + "…" : title;
  g.fillText(t.toUpperCase(), pad, capY);

  g.fillStyle = "rgba(23, 23, 22, 0.48)";
  g.font = "400 10px 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace";
  const a = artist.length > 30 ? artist.slice(0, 29) + "…" : artist;
  g.fillText(a, pad, capY + 14);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 1;
  tex.needsUpdate = true;
  touchCache(labelTexCache, cacheKey, tex);
  return tex;
}

function getCoverCacheKey(key: string, hasImg: boolean, hovered: boolean) {
  return `${key}:${hasImg ? "img" : "txt"}:${hovered ? 1 : 0}`;
}

function getOrCreateCoverTex(
  key: string,
  title: string,
  img: HTMLImageElement | null,
  hovered: boolean
): THREE.CanvasTexture {
  const cacheKey = getCoverCacheKey(key, Boolean(img), hovered);
  const existing = coverTexCache.get(cacheKey);
  if (existing) {
    touchCache(coverTexCache, cacheKey, existing);
    return existing;
  }

  const S = 1.25;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(SLEEVE_SIZE * S);
  canvas.height = Math.round(SLEEVE_SIZE * S);
  const g = canvas.getContext("2d")!;
  g.setTransform(S, 0, 0, S, 0, 0);
  drawCroppedArt(g, img, title, SLEEVE_SIZE, {
    font: "'Helvetica Neue', Helvetica, Arial, sans-serif",
    alpha: 0.16,
  });
  g.strokeStyle = hovered ? "#171716" : "rgba(23,23,22,0.28)";
  g.lineWidth = hovered ? 3 : 1.5;
  const inset = g.lineWidth / 2;
  g.strokeRect(inset, inset, SLEEVE_SIZE - g.lineWidth, SLEEVE_SIZE - g.lineWidth);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 2;
  tex.needsUpdate = true;
  touchCache(coverTexCache, cacheKey, tex);
  return tex;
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
  t.anisotropy = 2;
  return t;
}

function makeGridTex() {
  const c = document.createElement("canvas");
  c.width = c.height = STEP;
  const g = c.getContext("2d")!;
  g.clearRect(0, 0, STEP, STEP);

  g.strokeStyle = "rgba(23, 23, 22, 0.055)";
  g.lineWidth = 1;
  g.strokeRect(0.5, 0.5, STEP - 1, STEP - 1);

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

const SlotLabel = memo(function SlotLabel({
  releaseKey,
  index,
  release,
  x,
  y,
  visible,
  layoutGen,
  onMeshRef,
}: {
  releaseKey: string;
  index: number;
  release: LibraryRelease;
  x: number;
  y: number;
  visible: boolean;
  layoutGen: number;
  onMeshRef: (key: string, el: THREE.Mesh | null) => void;
}) {
  const { invalidate } = useThree();
  const cacheKey = getLabelCacheKey(index, release.title, release.artist);
  const [tex, setTex] = useState<THREE.CanvasTexture | null>(() => labelTexCache.get(cacheKey) ?? null);

  const refCb = useCallback(
    (el: THREE.Mesh | null) => {
      onMeshRef(releaseKey, el);
    },
    [onMeshRef, releaseKey]
  );

  useEffect(() => {
    const cached = labelTexCache.get(cacheKey);
    if (cached) {
      touchCache(labelTexCache, cacheKey, cached);
      setTex(cached);
      return;
    }
    let alive = true;
    const cancel = enqueueTexBuild(
      `lbl:${cacheKey}`,
      "label",
      () => {
        if (!alive) return;
        const built = getOrCreateLabelTex(index, release.title, release.artist);
        setTex(built);
        invalidate();
      },
      false
    );
    invalidate();
    return () => {
      alive = false;
      cancel();
    };
  }, [cacheKey, index, release.title, release.artist, layoutGen, invalidate]);

  if (!visible || !tex) return null;

  return (
    <mesh
      ref={refCb}
      position={[x, y, FLOOR_Z + 0.15]}
      frustumCulled={false}
      raycast={NO_RAYCAST}
    >
      <planeGeometry args={[STEP, STEP]} />
      <meshBasicMaterial map={tex} transparent depthWrite={false} />
    </mesh>
  );
});

const ExpanseSleeve = memo(function ExpanseSleeve({
  slot,
  hovered,
  hidden,
  inCoreViewport,
  layoutGen,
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
  inCoreViewport: boolean;
  layoutGen: number;
  grooveTex: THREE.Texture;
  onGroupRef: (key: string, el: THREE.Group | null) => void;
  onDiscRef: (key: string, el: THREE.Mesh | null) => void;
  onHover: (key: string | null) => void;
  onPointerTilt: (key: string, nx: number, ny: number) => void;
  onDragStart: (release: LibraryRelease, clientX: number, clientY: number) => void;
  onClick: (slot: SleeveSlot) => void;
}) {
  const { invalidate } = useThree();
  const { release } = slot;
  const releaseKey = release.key;

  const groupRefCb = useCallback(
    (el: THREE.Group | null) => onGroupRef(releaseKey, el),
    [onGroupRef, releaseKey]
  );
  const discRefCb = useCallback(
    (el: THREE.Mesh | null) => onDiscRef(releaseKey, el),
    [onDiscRef, releaseKey]
  );

  const [img, setImg] = useState<HTMLImageElement | null>(() =>
    release.coverUrl ? imageCache.get(release.coverUrl) ?? null : null
  );

  useEffect(() => {
    const url = release.coverUrl;
    if (!url) {
      setImg(null);
      return;
    }
    const cached = imageCache.get(url);
    if (cached) {
      setImg(cached);
      return;
    }
    let dead = false;
    loadDecodedImage(url).then((el) => {
      if (!dead && el) setImg(el);
    });
    return () => { dead = true; };
  }, [release.coverUrl]);

  const cacheKey = getCoverCacheKey(release.key, Boolean(img), hovered);
  const [coverTex, setCoverTex] = useState<THREE.Texture>(
    () => coverTexCache.get(cacheKey) ?? BLANK_TEX
  );

  useEffect(() => {
    const cached = coverTexCache.get(cacheKey);
    if (cached) {
      touchCache(coverTexCache, cacheKey, cached);
      setCoverTex(cached);
      invalidate();
      return;
    }
    let alive = true;
    if (hovered) {
      const built = getOrCreateCoverTex(release.key, release.title, img, true);
      setCoverTex(built);
      invalidate();
      return () => { alive = false; };
    }
    const cancel = enqueueTexBuild(
      `cov:${cacheKey}`,
      "cover",
      () => {
        if (!alive) return;
        const built = getOrCreateCoverTex(release.key, release.title, img, false);
        setCoverTex(built);
        invalidate();
      },
      inCoreViewport
    );
    invalidate();
    return () => {
      alive = false;
      cancel();
    };
  }, [cacheKey, release.key, release.title, img, hovered, inCoreViewport, layoutGen, invalidate]);

  return (
    <group
      ref={groupRefCb}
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
        onDiscRef={discRefCb}
      />
    </group>
  );
});

const ExpanseScene = memo(function ExpanseScene({
  slots,
  layoutGen,
  scrollRef,
  targetScrollRef,
  zoomRef,
  targetZoomRef,
  mouseRef,
  invalidateRef,
  hoveredKey,
  inspectedKey,
  hideInspected,
  queueOpen,
  inView,
  paused,
  draggedKey,
  onPortalDrag,
  onToggleQueue,
  onDropToQueue,
  onSetHover,
  onInspect,
  originGetterRef,
}: {
  slots: SleeveSlot[];
  layoutGen: number;
  scrollRef: React.MutableRefObject<{ x: number; y: number }>;
  targetScrollRef: React.MutableRefObject<{ x: number; y: number }>;
  zoomRef: React.MutableRefObject<number>;
  targetZoomRef: React.MutableRefObject<number>;
  mouseRef: React.MutableRefObject<{ nx: number; ny: number }>;
  invalidateRef: React.MutableRefObject<() => void>;
  hoveredKey: string | null;
  inspectedKey: string | null;
  hideInspected: boolean;
  queueOpen: boolean;
  inView: boolean;
  paused: boolean;
  draggedKey: string | null;
  onPortalDrag: (d: PortalDrag | null) => void;
  onToggleQueue: () => void;
  onDropToQueue?: (release: LibraryRelease) => void;
  onSetHover: (key: string | null) => void;
  onInspect: (slot: SleeveSlot, origin?: InspectOrigin) => void;
  originGetterRef?: React.MutableRefObject<((key: string) => InspectOrigin | null) | null>;
}) {
  const { size, camera, gl, scene, invalidate } = useThree();
  const groupRefs = useRef(new Map<string, THREE.Group | null>());
  const discRefs = useRef(new Map<string, THREE.Mesh | null>());
  const labelRefs = useRef(new Map<string, THREE.Mesh | null>());
  const motionMap = useRef(new Map<string, SleeveMotion>());
  const gridMeshRef = useRef<THREE.Mesh | null>(null);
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

  const [cullState, setCullState] = useState({ cx: 0, cy: 0, qz: 1 });
  const cullStateRef = useRef(cullState);
  cullStateRef.current = cullState;

  const registerLabelRef = useCallback((key: string, el: THREE.Mesh | null) => {
    labelRefs.current.set(key, el);
  }, []);
  const registerGroupRef = useCallback((key: string, el: THREE.Group | null) => {
    groupRefs.current.set(key, el);
  }, []);
  const registerDiscRef = useCallback((key: string, el: THREE.Mesh | null) => {
    discRefs.current.set(key, el);
  }, []);

  const handleHover = useCallback(
    (k: string | null) => {
      if (!k) tiltRef.current.key = null;
      onSetHover(k);
      invalidate();
    },
    [onSetHover, invalidate]
  );

  const handlePointerTilt = useCallback(
    (key: string, nx: number, ny: number) => {
      tiltRef.current = { key, nx, ny };
      invalidate();
    },
    [invalidate]
  );

  const handleDragStart = useCallback(
    (release: LibraryRelease, clientX: number, clientY: number) => {
      dragRef.current = {
        key: release.key,
        release,
        startX: clientX,
        startY: clientY,
        dragging: false,
        autoOpenedQueue: false,
      };
    },
    []
  );

  // Reset cull window when query/sort changes so newly matched records immediately appear
  useEffect(() => {
    setCullState({ cx: 0, cy: 0, qz: Math.max(0.1, zoomRef.current) });
    invalidate();
  }, [layoutGen, invalidate, zoomRef]);

  useEffect(() => {
    invalidateRef.current = invalidate;
    return () => { invalidateRef.current = () => {}; };
  }, [invalidate, invalidateRef]);

  useEffect(() => {
    invalidate();
  }, [inView, hoveredKey, inspectedKey, hideInspected, draggedKey, slots, size.width, size.height, invalidate]);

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

  const baseCamZ = useMemo(
    () => (size.height / 2) / Math.tan(THREE.MathUtils.degToRad(CAM_FOV / 2)),
    [size.height]
  );

  useEffect(() => {
    const nextZ = baseCamZ / Math.max(0.05, zoomRef.current);
    camera.position.z = nextZ;
    camera.near = Math.max(10, nextZ * 0.15);
    camera.far = Math.max(4000, nextZ * 2.5);
    camera.updateProjectionMatrix();
    invalidate();
  }, [camera, baseCamZ, invalidate, zoomRef]);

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
        invalidate();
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
      invalidate();
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      document.body.dataset.libDragging = "0";
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [size.width, queueOpen, onToggleQueue, onDropToQueue, onPortalDrag, invalidate]);

  const toWorld = useCallback(
    (slot: SleeveSlot) => ({
      x: slot.x + SLEEVE_SIZE / 2 - size.width / 2,
      y: size.height / 2 - (slot.y + SLEEVE_SIZE / 2),
    }),
    [size.width, size.height]
  );

  const viewBounds = useMemo(() => {
    const viewX = cullState.cx * CULL_STEP;
    const viewY = cullState.cy * CULL_STEP;
    const invZ = 1 / Math.max(0.05, cullState.qz);
    const halfW = (size.width * invZ) / 2;
    const halfH = (size.height * invZ) / 2;
    const centerX = viewX + size.width / 2;
    const centerY = viewY + size.height / 2;
    const margin = CULL_MARGIN * Math.max(1, invZ);
    return {
      coreMinX: centerX - halfW,
      coreMaxX: centerX + halfW,
      coreMinY: centerY - halfH,
      coreMaxY: centerY + halfH,
      minX: centerX - halfW - margin,
      maxX: centerX + halfW + margin,
      minY: centerY - halfH - margin,
      maxY: centerY + halfH + margin,
    };
  }, [cullState.cx, cullState.cy, cullState.qz, size.width, size.height]);

  const visibleSlots = useMemo(() => {
    return slots.filter((s) => {
      const k = s.release.key;
      if (k === hoveredKey || k === inspectedKey || k === draggedKey) return true;
      if (!s.matched) return false;
      return (
        s.x + SLEEVE_SIZE >= viewBounds.minX &&
        s.x <= viewBounds.maxX &&
        s.y + SLEEVE_SIZE >= viewBounds.minY &&
        s.y <= viewBounds.maxY
      );
    });
  }, [slots, viewBounds, hoveredKey, inspectedKey, draggedKey]);

  const gridOrigin = useMemo(() => {
    if (!slots.length) return { x: 0, y: 0 };
    const c = toWorld(slots[0]);
    return { x: c.x + STEP / 2, y: c.y + STEP / 2 };
  }, [slots, toWorld]);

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

  const handleSleeveClick = useCallback(
    (s: SleeveSlot) => {
      if (dragRef.current.dragging || performance.now() - suppressClickRef.current < 220) return;
      onInspect(s, measureOrigin(s.release.key));
    },
    [onInspect, measureOrigin]
  );

  useEffect(() => {
    if (!originGetterRef) return;
    originGetterRef.current = (key: string) => measureOrigin(key) ?? null;
    return () => { originGetterRef.current = null; };
  }, [originGetterRef, measureOrigin]);

  useFrame((_, dtRaw) => {
    if (paused) return;
    const dt = Math.min(dtRaw, 0.05);
    const k = Math.min(1, dt * 11);
    const { nx: mx, ny: my } = mouseRef.current;

    const budget = enterClock.current < 1.35 ? 8 : TEX_BUILD_BUDGET;
    let needsMore = drainTexBuildQueue(budget);

    const scrollK = 1 - Math.exp(-12 * dt);
    const dScrollX = targetScrollRef.current.x - scrollRef.current.x;
    const dScrollY = targetScrollRef.current.y - scrollRef.current.y;
    if (Math.abs(dScrollX) > 0.25 || Math.abs(dScrollY) > 0.25) {
      scrollRef.current.x += dScrollX * scrollK;
      scrollRef.current.y += dScrollY * scrollK;
      needsMore = true;
    } else {
      scrollRef.current.x = targetScrollRef.current.x;
      scrollRef.current.y = targetScrollRef.current.y;
    }

    const dZoom = targetZoomRef.current - zoomRef.current;
    if (Math.abs(dZoom) > 0.001) {
      zoomRef.current += dZoom * scrollK;
      needsMore = true;
    } else {
      zoomRef.current = targetZoomRef.current;
    }

    const curZ = Math.max(0.05, zoomRef.current);
    const nextCx = Math.round(scrollRef.current.x / CULL_STEP);
    const nextCy = Math.round(scrollRef.current.y / CULL_STEP);
    const nextQz = Math.max(0.05, Math.round(curZ * 20) / 20);
    if (
      nextCx !== cullStateRef.current.cx ||
      nextCy !== cullStateRef.current.cy ||
      nextQz !== cullStateRef.current.qz
    ) {
      setCullState({ cx: nextCx, cy: nextCy, qz: nextQz });
      needsMore = true;
    }

    if (inView && !prevInView.current) {
      enterClock.current = 0;
    }
    prevInView.current = inView;

    if (inView) {
      if (enterClock.current < 1.35) {
        enterClock.current = Math.min(enterClock.current + dt, 10);
        needsMore = true;
      }
    } else {
      enterClock.current = 0;
    }

    const tEnter = enterClock.current;

    if (gridMatRef.current) {
      const gProg = Math.min(1, Math.max(0, (tEnter - GRID_FADE_START) / GRID_FADE_DUR));
      gridMatRef.current.opacity = inView ? easeInOutCubic(gProg) * 0.95 : 0;
      if (inView && gProg < 1) needsMore = true;
    }

    // Snap the tiled grid to follow the camera seamlessly in both axes
    if (gridMeshRef.current) {
      const snapX = gridOrigin.x + Math.round((scrollRef.current.x - gridOrigin.x) / STEP) * STEP;
      const snapY = gridOrigin.y + Math.round((-scrollRef.current.y - gridOrigin.y) / STEP) * STEP;
      gridMeshRef.current.position.set(snapX, snapY, FLOOR_Z - 0.5);
    }

    const swayScale = Math.min(1, 1 / curZ);
    const targetCamX = scrollRef.current.x + mx * 38 * CAM_SWAY * swayScale;
    const targetCamY = -scrollRef.current.y - my * 28 * CAM_SWAY * swayScale;
    const targetCamZ = baseCamZ / curZ;
    if (
      Math.abs(targetCamX - camera.position.x) > 0.1 ||
      Math.abs(targetCamY - camera.position.y) > 0.1 ||
      Math.abs(targetCamZ - camera.position.z) > 0.25
    ) {
      camera.position.x += (targetCamX - camera.position.x) * Math.min(1, dt * 12);
      camera.position.y += (targetCamY - camera.position.y) * Math.min(1, dt * 12);
      camera.position.z += (targetCamZ - camera.position.z) * Math.min(1, dt * 12);
      const neededNear = Math.max(10, camera.position.z * 0.15);
      const neededFar = Math.max(4000, camera.position.z * 2.5);
      if (
        Math.abs(camera.near - neededNear) > 5 ||
        Math.abs(camera.far - neededFar) > 500
      ) {
        camera.near = neededNear;
        camera.far = neededFar;
        camera.updateProjectionMatrix();
      }
      needsMore = true;
    }
    camera.lookAt(
      scrollRef.current.x + mx * 10 * CAM_SWAY * swayScale,
      -scrollRef.current.y - my * 8 * CAM_SWAY * swayScale,
      0
    );

    if (lightRef.current) {
      const lx = scrollRef.current.x - 240 - mx * 160;
      const ly = -scrollRef.current.y + 120 - my * 140;
      if (Math.abs(lx - lightRef.current.position.x) > 0.5 || Math.abs(ly - lightRef.current.position.y) > 0.5) {
        lightRef.current.position.x += (lx - lightRef.current.position.x) * Math.min(1, dt * 10);
        lightRef.current.position.y += (ly - lightRef.current.position.y) * Math.min(1, dt * 10);
        needsMore = true;
      }
      lightRef.current.target.position.set(scrollRef.current.x, -scrollRef.current.y, 0);
      lightRef.current.target.updateMatrixWorld();
    }

    for (let i = 0; i < visibleSlots.length; i++) {
      const slot = visibleSlots[i];
      const { release, matched } = slot;
      const target = toWorld(slot);
      let m = motionMap.current.get(release.key);
      if (!m) {
        const settled = tEnter > 1.2;
        m = settled
          ? { x: target.x, y: target.y, z: matched ? 10 : -60, rotX: 0.03, rotY: 0, scale: matched ? 1 : 0.001, peek: 0 }
          : { x: target.x, y: target.y - 260, z: 180, rotX: 0.45, rotY: 0, scale: 0.001, peek: 0 };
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

      if (
        (inView && flyP < 1) ||
        Math.abs(target.x - m.x) > 0.25 ||
        Math.abs(goalY - m.y) > 0.25 ||
        Math.abs(goalZ - m.z) > 0.25 ||
        Math.abs(goalRotX - m.rotX) > 0.002 ||
        Math.abs(goalRotY - m.rotY) > 0.002 ||
        Math.abs(goalScale - m.scale) > 0.002 ||
        Math.abs(goalPeek - m.peek) > 0.2
      ) {
        needsMore = true;
      }

      const grp = groupRefs.current.get(release.key);
      if (grp) {
        grp.visible = !isBeingDragged && !(hideInspected && inspectedKey === release.key) && m.scale > 0.02 && flyP > 0;
        grp.position.set(m.x, m.y, m.z);
        grp.rotation.set(m.rotX, m.rotY, 0);
        grp.scale.setScalar(m.scale);
      }

      const lbl = labelRefs.current.get(release.key);
      if (lbl) {
        lbl.position.set(m.x, m.y, FLOOR_Z + 0.15);
      }

      const dm = discRefs.current.get(release.key);
      if (dm) dm.position.set(DISC_BASE_X + m.peek, 0, 0);
    }

    if (needsMore || landingRef.current.size > 0 || draggedKey !== null) {
      invalidate();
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
      <mesh ref={gridMeshRef} position={[gridOrigin.x, gridOrigin.y, FLOOR_Z - 0.5]} raycast={NO_RAYCAST}>
        <planeGeometry args={[STEP * GRID_TILES, STEP * GRID_TILES]} />
        <meshBasicMaterial ref={gridMatRef} map={gridTex} transparent opacity={0} depthWrite={false} />
      </mesh>
      <mesh position={[0, 0, FLOOR_Z]} receiveShadow raycast={NO_RAYCAST}>
        <planeGeometry args={[10000, 10000]} />
        <shadowMaterial transparent opacity={0.18} depthWrite={false} />
      </mesh>

      {visibleSlots.map((slot) => {
        const w = toWorld(slot);
        return (
          <SlotLabel
            key={`lbl:${slot.release.key}`}
            releaseKey={slot.release.key}
            index={slot.index}
            release={slot.release}
            x={w.x}
            y={w.y}
            visible={slot.matched && inView}
            layoutGen={layoutGen}
            onMeshRef={registerLabelRef}
          />
        );
      })}

      {visibleSlots.map((slot) => {
        const inCoreViewport =
          slot.x + SLEEVE_SIZE >= viewBounds.coreMinX &&
          slot.x <= viewBounds.coreMaxX &&
          slot.y + SLEEVE_SIZE >= viewBounds.coreMinY &&
          slot.y <= viewBounds.coreMaxY;
        return (
          <ExpanseSleeve
            key={slot.release.key}
            slot={slot}
            hovered={hoveredKey === slot.release.key}
            hidden={draggedKey === slot.release.key || (hideInspected && inspectedKey === slot.release.key)}
            inCoreViewport={inCoreViewport}
            layoutGen={layoutGen}
            grooveTex={grooveTex}
            onGroupRef={registerGroupRef}
            onDiscRef={registerDiscRef}
            onHover={handleHover}
            onPointerTilt={handlePointerTilt}
            onDragStart={handleDragStart}
            onClick={handleSleeveClick}
          />
        );
      })}
    </>
  );
});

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
  const [layoutGen, setLayoutGen] = useState(0);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [panning, setPanning] = useState(false);
  const [portalDrag, setPortalDrag] = useState<PortalDrag | null>(null);
  const [viewport, setViewport] = useState({
    w: typeof window !== "undefined" ? window.innerWidth : 1280,
    h: typeof window !== "undefined" ? window.innerHeight : 720,
  });

  const scrollRef = useRef({ x: 0, y: 0 });
  const targetScrollRef = useRef({ x: 0, y: 0 });
  const zoomRef = useRef(1);
  const targetZoomRef = useRef(1);
  const mouseRef = useRef({ nx: 0, ny: 0 });
  const invalidateRef = useRef<() => void>(() => {});
  const panRef = useRef<{ active: boolean; lastX: number; lastY: number }>({
    active: false,
    lastX: 0,
    lastY: 0,
  });

  const handleInspect = useCallback(
    (slot: SleeveSlot, origin?: InspectOrigin) => onInspect(slot.release, origin),
    [onInspect]
  );

  useEffect(() => {
    const first = releases.slice(0, 16);
    first.forEach((r) => {
      if (r.coverUrl) void loadDecodedImage(r.coverUrl);
    });
  }, [releases]);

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
        const invZ = 1 / Math.max(0.05, zoomRef.current);
        targetScrollRef.current.x -= dx * invZ;
        targetScrollRef.current.y -= dy * invZ;
      }
      if (inView && !paused) invalidateRef.current();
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
  }, [inView, paused]);

  const { slots, height } = useMemo(
    () => computeGridLayout(releases, query, sort, viewport.w, viewport.h),
    [releases, query, sort, viewport.w, viewport.h]
  );

  const matchCount = useMemo(() => slots.filter((s) => s.matched).length, [slots]);

  // Compute zoom limits: max zoom fits 1 single album; min zoom fits the entire diamond of matched albums
  const { minZoom, maxZoom } = useMemo(() => {
    const matched = slots.filter((s) => s.matched);
    const singleSpan = SLEEVE_SIZE + SLEEVE_GAP * 0.6;
    const maxZ = Math.max(
      1,
      Math.min(viewport.w / singleSpan, viewport.h / singleSpan)
    );

    if (matched.length === 0) {
      return { minZoom: 0.25, maxZoom: maxZ };
    }

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < matched.length; i++) {
      const s = matched[i];
      if (s.x < minX) minX = s.x;
      if (s.x + SLEEVE_SIZE > maxX) maxX = s.x + SLEEVE_SIZE;
      if (s.y < minY) minY = s.y;
      if (s.y + SLEEVE_SIZE > maxY) maxY = s.y + SLEEVE_SIZE;
    }

    const totalW = Math.max(singleSpan, maxX - minX + SLEEVE_GAP * 2);
    const totalH = Math.max(singleSpan, maxY - minY + SLEEVE_GAP * 2);
    const fitAll = Math.min(viewport.w / totalW, viewport.h / totalH);
    const minZ = Math.max(0.05, Math.min(1, fitAll));
    return { minZoom: minZ, maxZoom: maxZ };
  }, [slots, viewport.w, viewport.h]);

  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      if (inspectedKey) return;

      // Ctrl + scroll (or trackpad pinch): zoom in/out
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const factor = Math.exp(-e.deltaY * 0.0025);
        targetZoomRef.current = Math.max(
          minZoom,
          Math.min(maxZoom, targetZoomRef.current * factor)
        );
        invalidateRef.current();
        return;
      }

      const invZ = 1 / Math.max(0.05, zoomRef.current);
      if (e.shiftKey) {
        targetScrollRef.current.x += (e.deltaY !== 0 ? e.deltaY : e.deltaX) * invZ;
        invalidateRef.current();
        return;
      }
      const maxScrollY = Math.max(0, (height - viewport.h) / 2);
      targetScrollRef.current.y = Math.max(
        -maxScrollY,
        Math.min(maxScrollY, targetScrollRef.current.y + e.deltaY * invZ)
      );
      if (Math.abs(e.deltaX) > 0) {
        targetScrollRef.current.x += e.deltaX * invZ;
      }
      invalidateRef.current();
    };
    window.addEventListener("wheel", onWheel, { passive: false });
    return () => window.removeEventListener("wheel", onWheel);
  }, [height, viewport.h, inspectedKey, minZoom, maxZoom]);

  const resetLayout = () => {
    clearTexBuildQueues();
    scrollRef.current.x = 0;
    scrollRef.current.y = 0;
    targetScrollRef.current.x = 0;
    targetScrollRef.current.y = 0;
    zoomRef.current = 1;
    targetZoomRef.current = 1;
    setLayoutGen((g) => g + 1);
    invalidateRef.current();
  };

  return (
    <div className="lib-shell">
      <LibraryBar
        query={query}
        onQueryChange={(q) => {
          setQuery(q);
          resetLayout();
        }}
        sort={sort}
        onSortChange={(s) => {
          setSort(s);
          resetLayout();
        }}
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
            invalidateRef.current();
          }
        }}
        onAuxClick={(e) => {
          if (e.button === 1) e.preventDefault();
        }}
      >
        <Canvas
          flat
          shadows
          dpr={[1, 1.5]}
          frameloop="demand"
          gl={{ preserveDrawingBuffer: false, antialias: true }}
          camera={{ fov: CAM_FOV, position: [0, 0, 1400], near: 10, far: 4000 }}
        >
          <ExpanseScene
            slots={slots}
            layoutGen={layoutGen}
            scrollRef={scrollRef}
            targetScrollRef={targetScrollRef}
            zoomRef={zoomRef}
            targetZoomRef={targetZoomRef}
            mouseRef={mouseRef}
            invalidateRef={invalidateRef}
            hoveredKey={hoveredKey}
            inspectedKey={inspectedKey}
            hideInspected={hideInspected}
            queueOpen={queueOpen}
            inView={inView}
            paused={paused}
            draggedKey={portalDrag?.release.key ?? null}
            onPortalDrag={setPortalDrag}
            onToggleQueue={onToggleQueue}
            onDropToQueue={onDropToQueue}
            onSetHover={setHoveredKey}
            onInspect={handleInspect}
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
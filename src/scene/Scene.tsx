import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { drawGrooveCanvas, drawLabelCanvas, easeInOutCubic, easeOutCubic, makeSheenTex } from "../lib/media";

export type Spin = { angle: number; speed: number; scrubbing: boolean };
export const platterRadius = (w: number, h: number) => Math.min(w, h) * 0.34;

const DEPTH = 10;
const PLATTER_TOP = -9;
const LIFT = 260;
const RPM = (100 / 3) * (Math.PI / 30);
const easeIn = (t: number) => t * t * t;

function buildPlatterCanvas() {
  const c = document.createElement("canvas");
  c.width = c.height = 1024;
  const g = c.getContext("2d")!;
  g.fillStyle = "#d2d1cc";
  g.fillRect(0, 0, 1024, 1024);
  g.strokeStyle = "rgba(23,23,22,.28)";
  g.lineWidth = 2;
  for (const r of [466, 509]) {
    g.beginPath();
    g.arc(512, 512, r, 0, 7);
    g.stroke();
  }
  g.fillStyle = "#171716";
  for (let i = 0; i < 120; i++) {
    const a = (i / 120) * Math.PI * 2;
    g.beginPath();
    g.arc(512 + Math.cos(a) * 488, 512 + Math.sin(a) * 488, i % 10 === 0 ? 6 : 3.5, 0, 7);
    g.fill();
  }
  return c;
}

function grooveTex(bandFracs: number[]) {
  const c = document.createElement("canvas");
  drawGrooveCanvas(c, bandFracs, { size: 1024, rIn: 190, rOut: 500, bandAlpha: 0.88, rim: false });
  const t = new THREE.CanvasTexture(c);
  t.anisotropy = 8;
  return t;
}

function platterTex() {
  const c = buildPlatterCanvas();
  const t = new THREE.CanvasTexture(c);
  t.anisotropy = 8;
  return t;
}

function labelTex(artist: string, title: string) {
  const c = document.createElement("canvas");
  drawLabelCanvas(c, null, title, artist, { size: 512, spindleR: 7, spindleColor: "#171716", border: false });
  return new THREE.CanvasTexture(c);
}

function useTex(url: string | null) {
  const [t, setT] = useState<THREE.Texture | null>(null);
  useEffect(() => {
    setT(null);
    if (!url) return;
    let dead = false;
    let loaded: THREE.Texture | null = null;
    new THREE.TextureLoader().load(url, (tex) => {
      if (dead) return tex.dispose();
      loaded = tex;
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 8;
      const im = tex.image as HTMLImageElement;
      const a = im.width / im.height;
      tex.center.set(0.5, 0.5);
      if (a > 1) tex.repeat.set(1 / a, 1);
      else tex.repeat.set(1, a);
      setT(tex);
    });
    return () => {
      dead = true;
      if (loaded) loaded.dispose();
    };
  }, [url]);
  return t;
}

function useImage(url: string | null) {
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  useEffect(() => {
    setImg(null);
    if (!url) return;
    let dead = false;
    const im = new Image();
    im.crossOrigin = "anonymous";
    im.onload = () => {
      if (!dead) setImg(im);
    };
    im.src = url;
    return () => {
      dead = true;
    };
  }, [url]);
  return img;
}

type WorldProps = {
  spin: React.MutableRefObject<Spin>;
  playing: boolean;
  trackKey: string | null;
  instantSeatKey?: string | null;
  bandFracs?: number[];
  art: string | null;
  artist: string;
  title: string;
  onSeated: () => void;
  away?: boolean;
  hudRef?: React.RefObject<HTMLDivElement | null>;
  invalidateRef?: React.MutableRefObject<(() => void) | null>;
};

type FlatIdleHandler = (flatIdle: boolean, hasDisc: boolean, key: string | null) => void;

const EXIT_DUR = 0.85; // matches EXIT_LISTEN_MS in App.tsx

function CameraRig({
  away = false,
  hudRef,
  prog,
}: {
  away?: boolean;
  hudRef?: React.RefObject<HTMLDivElement | null>;
  prog: React.MutableRefObject<number>;
}) {
  const { camera, size, invalidate } = useThree();

  useEffect(() => {
    invalidate();
  }, [away, size.width, size.height, invalidate]);

  useFrame((_, dtRaw) => {
    const dt = Math.min(dtRaw, 0.05);
    const target = away ? 1 : 0;
    const speed = 1 / EXIT_DUR;

    if (prog.current < target) {
      prog.current = Math.min(target, prog.current + dt * speed);
    } else if (prog.current > target) {
      prog.current = Math.max(target, prog.current - dt * speed);
    }

    const p = prog.current;
    const tiltK = easeInOutCubic(Math.min(1, p / 0.62));
    const zoomK = tiltK;
    const slideK = easeInOutCubic(Math.min(1, Math.max(0, (p - 0.62) / 0.38)));

    const persp = camera as THREE.PerspectiveCamera;
    const fov = THREE.MathUtils.lerp(1, 28, tiltK);
    const h = Math.max(1, size.height);
    const baseZ = (h / 2) / Math.tan(THREE.MathUtils.degToRad(fov / 2));
    const z = baseZ * (1 + zoomK * 0.16);
    const slidePx = slideK * h * 1.25;
    const tiltDeg = tiltK * 14;

    persp.fov = fov;
    persp.near = Math.max(1, z - 1000);
    persp.far = z + 1000;
    const tilt = THREE.MathUtils.degToRad(tiltDeg);
    persp.position.set(0, -Math.sin(tilt) * z, Math.cos(tilt) * z);
    persp.rotation.set(tilt, 0, 0);
    persp.translateY((-slidePx * z) / baseZ);
    persp.updateProjectionMatrix();

    const el = hudRef?.current;
    if (el) {
      const uiPersp = Math.min(40000, baseZ);
      const uiScale = 1 / (1 + zoomK * 0.16);
      el.style.transform =
        p === 0
          ? ""
          : `perspective(${uiPersp.toFixed(1)}px) translate3d(0, ${(-slidePx).toFixed(2)}px, 0) scale3d(${uiScale.toFixed(4)}, ${uiScale.toFixed(4)}, ${uiScale.toFixed(4)}) rotateX(${tiltDeg.toFixed(2)}deg)`;
    }

    if (prog.current !== target) invalidate();
  });

  return null;
}

function Faceplate({ R }: { R: number }) {
  const { size } = useThree();
  const face = useMemo(() => {
    const w = size.width * 3;
    const h = size.height * 3;
    const s = new THREE.Shape();
    s.moveTo(-w / 2, -h / 2);
    s.lineTo(w / 2, -h / 2);
    s.lineTo(w / 2, h / 2);
    s.lineTo(-w / 2, h / 2);
    s.closePath();
    const hole = new THREE.Path();
    hole.absarc(0, 0, R, 0, Math.PI * 2, true);
    s.holes.push(hole);
    return new THREE.ShapeGeometry(s, 160);
  }, [size.width, size.height, R]);

  useEffect(() => () => face.dispose(), [face]);

  return (
    <group>
      {/* Unlit, so it matches the background exactly */}
      <mesh geometry={face} renderOrder={0}>
        <meshBasicMaterial color="#e8e7e3" />
      </mesh>
      {/* Walls of the platter well only: a flat face has no outer edge to show up as a line */}
      <mesh position={[0, 0, -DEPTH / 2]} rotation={[Math.PI / 2, 0, 0]}>
        <cylinderGeometry args={[R, R, DEPTH, 160, 1, true]} />
        <meshStandardMaterial color="#e8e7e3" roughness={0.9} side={THREE.BackSide} />
      </mesh>
      <mesh position={[0, 0, -DEPTH]}>
        <circleGeometry args={[R, 160]} />
        <meshStandardMaterial color="#a9a8a3" roughness={0.95} />
      </mesh>
      <mesh position={[0, 0, 0.05]}>
        <ringGeometry args={[R, R + 2.5, 160]} />
        <meshBasicMaterial color="#f7f6f2" />
      </mesh>
      <mesh position={[0, 0, -DEPTH + 0.05]}>
        <ringGeometry args={[R * 0.985, R, 160]} />
        <meshBasicMaterial color="#7d7c77" />
      </mesh>
    </group>
  );
}

function Deck({
  R,
  active,
  away,
  spin,
  playing,
  trackKey,
  instantSeatKey,
  bandFracs = [],
  art,
  artist,
  title,
  onSeated,
  invalidateRef,
  camProg,
  onFlatIdleChange,
}: WorldProps & {
  R: number;
  active: boolean;
  camProg: React.MutableRefObject<number>;
  onFlatIdleChange: FlatIdleHandler;
}) {
  const { invalidate } = useThree();
  const plat = useRef<THREE.Group>(null!);
  const lift = useRef<THREE.Group>(null!);
  const rot = useRef<THREE.Group>(null!);
  const label = useRef<THREE.MeshStandardMaterial>(null!);
  const lastFlatIdle = useRef<boolean | null>(null);
  const lastHasDisc = useRef<boolean | null>(null);
  const lastKey = useRef<string | null>(null);
  const s = useRef({
    key: null as string | null,
    phase: "idle" as "idle" | "lift" | "drop" | "eject",
    t: 0,
    has: false,
  });

  useEffect(() => {
    if (!invalidateRef) return;
    invalidateRef.current = () => {
      invalidate();
    };
    return () => {
      invalidateRef.current = null;
    };
  }, [invalidateRef, invalidate]);

  const bandSig = bandFracs.map((f) => f.toFixed(4)).join(",");
  const tex = useMemo(() => grooveTex(bandFracs), [bandSig]);
  const sheen = useMemo(() => makeSheenTex(0.5), []);
  const pTex = useMemo(platterTex, []);
  const artTex = useTex(art);
  const txtTex = useMemo(() => labelTex(artist, title), [artist, title]);

  useEffect(() => () => tex.dispose(), [tex]);
  useEffect(() => () => {
    sheen.dispose();
    pTex.dispose();
  }, [sheen, pTex]);
  useEffect(() => () => txtTex.dispose(), [txtTex]);

  useEffect(() => {
    invalidate();
  }, [active, away, trackKey, instantSeatKey, bandSig, artTex, txtTex, playing, invalidate]);

  const Rd = R * 0.9;
  const platR = R * 0.985;
  const base = PLATTER_TOP + 1.5;

  useFrame((_, dtRaw) => {
    const dt = Math.min(dtRaw, 0.05);
    const st = s.current;
    let justSeated = false;

    if (trackKey !== st.key) {
      st.key = trackKey;
      st.t = 0;
      if (trackKey === null) {
        st.has = false;
        st.phase = "idle";
      } else if (instantSeatKey && trackKey === instantSeatKey) {
        st.has = true;
        st.phase = "idle";
        justSeated = true;
      } else if (st.has && st.phase !== "eject") {
        st.phase = "lift";
      } else {
        st.has = true;
        st.phase = "drop";
      }
    }

    let y = 0;
    let z = 0;
    let tilt = 0;
    let sc = 1;
    if (st.phase === "eject") {
      st.t += dt / 0.34;
      const p = Math.min(st.t, 1);
      const k = easeIn(p);
      y = k * (R * 2.5);
      z = Math.min(p * 1.4, 1) * 14;
      sc = 1 + Math.min(p * 1.4, 1) * 0.015;
      if (st.t >= 1) {
        st.has = false;
        st.phase = "idle";
        y = 0;
        z = 0;
        sc = 1;
      }
    } else if (st.phase === "lift") {
      st.t += dt / 0.5;
      const k = easeInOutCubic(Math.min(st.t, 1));
      z = k * LIFT;
      tilt = k * 0.18;
      sc = 1 + (z / LIFT) * 0.06;
      if (st.t >= 1) {
        spin.current.angle = 0;
        st.phase = "drop";
        st.t = 0;
      }
    } else if (st.phase === "drop") {
      st.t += dt / 0.9;
      const k = easeOutCubic(Math.min(st.t, 1));
      z = (1 - k) * LIFT;
      tilt = (1 - k) * 0.22;
      sc = 1 + (z / LIFT) * 0.08;
      if (st.t >= 1) {
        st.phase = "idle";
        justSeated = true;
      }
    }

    const want = artTex ?? txtTex;
    if (st.has && st.phase !== "lift" && st.phase !== "eject" && label.current.map !== want) {
      label.current.map = want;
      label.current.needsUpdate = true;
    }

    // Flat only once the disc is at rest AND the camera has fully returned
    const isFlatIdle = st.phase === "idle" && !away && camProg.current === 0;
    if (!isFlatIdle) {
      const sp = spin.current;
      const target = playing && st.phase === "idle" && st.has ? RPM : 0;
      sp.speed += (target - sp.speed) * Math.min(1, dt * (target ? 1.8 : 3));
      if (target === 0 && Math.abs(sp.speed) < 0.001) sp.speed = 0;
      if (!sp.scrubbing) sp.angle += sp.speed * dt;
    }

    lift.current.visible = st.has;
    lift.current.position.set(0, y, base + z);
    lift.current.rotation.x = tilt;
    lift.current.scale.setScalar(sc);
    rot.current.rotation.z = -spin.current.angle;
    plat.current.rotation.z = -spin.current.angle;

    if (
      lastFlatIdle.current !== isFlatIdle ||
      lastHasDisc.current !== st.has ||
      lastKey.current !== st.key
    ) {
      lastFlatIdle.current = isFlatIdle;
      lastHasDisc.current = st.has;
      lastKey.current = st.key;
      onFlatIdleChange(isFlatIdle, st.has, st.key);
    }

    // Keep WebGL rendering ONLY during 3D animations (lift/drop/eject/away)
    if (active && !isFlatIdle) {
      invalidate();
    }
    if (justSeated) onSeated();
  });

  return (
    <>
      <group ref={plat}>
        <mesh position={[0, 0, (PLATTER_TOP - DEPTH) / 2]} rotation={[Math.PI / 2, 0, 0]}>
          <cylinderGeometry args={[platR, platR, PLATTER_TOP + DEPTH, 160]} />
          <meshStandardMaterial color="#bdbcb7" roughness={0.9} />
        </mesh>
        <mesh position={[0, 0, PLATTER_TOP + 0.25]}>
          <circleGeometry args={[platR, 160]} />
          <meshStandardMaterial
            map={pTex}
            roughness={0.9}
            polygonOffset
            polygonOffsetFactor={-1}
            polygonOffsetUnits={-1}
          />
        </mesh>
      </group>

      <group ref={lift}>
        <group ref={rot}>
          <mesh rotation={[Math.PI / 2, 0, 0]}>
            <cylinderGeometry args={[Rd, Rd, 3, 64]} />
            <meshStandardMaterial color="#101010" roughness={0.5} />
          </mesh>
          <mesh position={[0, 0, 1.52]}>
            <circleGeometry args={[Rd * 0.995, 64]} />
            <meshStandardMaterial map={tex} roughness={0.4} />
          </mesh>
          <mesh position={[0, 0, 1.55]}>
            <ringGeometry args={[Rd * 0.982, Rd * 0.995, 64]} />
            <meshBasicMaterial color="#2a2a2a" />
          </mesh>
          <mesh position={[0, 0, 1.6]}>
            <circleGeometry args={[Rd * 0.3, 96]} />
            <meshStandardMaterial ref={label} color="#ffffff" roughness={0.85} />
          </mesh>
          <mesh position={[0, 0, 2]} rotation={[Math.PI / 2, 0, 0]}>
            <cylinderGeometry args={[4, 4, 6, 24]} />
            <meshStandardMaterial color="#e8e7e3" roughness={0.6} />
          </mesh>
        </group>
        <mesh position={[0, 0, 1.9]}>
          <circleGeometry args={[Rd * 0.995, 64]} />
          <meshBasicMaterial map={sheen} transparent opacity={0.16} depthWrite={false} />
        </mesh>
      </group>
    </>
  );
}

function FlatSpinner({
  visible,
  playing,
  hasDisc,
  spin,
  bandFracs = [],
  art,
  artist,
  title,
}: {
  visible: boolean;
  playing: boolean;
  hasDisc: boolean;
  spin: React.MutableRefObject<Spin>;
  bandFracs?: number[];
  art: string | null;
  artist: string;
  title: string;
}) {
  const [size, setSize] = useState({ w: window.innerWidth, h: window.innerHeight });
  const rotRef = useRef<HTMLCanvasElement>(null);
  const sheenRef = useRef<HTMLCanvasElement>(null);
  const artImg = useImage(art);

  useEffect(() => {
    const onResize = () => setSize({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const R = platterRadius(size.w, size.h);
  const platR = R * 0.985;
  const Rd = R * 0.9;
  const dim = Math.ceil(platR * 2);
  const bandSig = bandFracs.map((f) => f.toFixed(4)).join(",");

  // Draw the static composite (platter + vinyl grooves + label + spindle) once per track/resize
  useEffect(() => {
    const c = rotRef.current;
    if (!c) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const px = Math.round(dim * dpr);
    c.width = px;
    c.height = px;
    const g = c.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, dim, dim);

    const cx = dim / 2;
    const cy = dim / 2;

    // 1. Platter
    const pCanvas = buildPlatterCanvas();
    g.save();
    g.beginPath();
    g.arc(cx, cy, platR, 0, Math.PI * 2);
    g.clip();
    g.drawImage(pCanvas, cx - platR, cy - platR, platR * 2, platR * 2);
    g.restore();

    if (hasDisc) {
      // 2. Vinyl body
      g.fillStyle = "#101010";
      g.beginPath();
      g.arc(cx, cy, Rd, 0, Math.PI * 2);
      g.fill();

      // 3. Grooves
      const gCanvas = document.createElement("canvas");
      drawGrooveCanvas(gCanvas, bandFracs, { size: 1024, rIn: 190, rOut: 500, bandAlpha: 0.88, rim: false });
      const gRad = Rd * 0.995;
      g.save();
      g.beginPath();
      g.arc(cx, cy, gRad, 0, Math.PI * 2);
      g.clip();
      g.drawImage(gCanvas, cx - gRad, cy - gRad, gRad * 2, gRad * 2);
      g.restore();

      // 4. Outer rim ring
      g.strokeStyle = "#2a2a2a";
      g.lineWidth = Math.max(1, Rd * (0.995 - 0.982));
      g.beginPath();
      g.arc(cx, cy, Rd * ((0.995 + 0.982) / 2), 0, Math.PI * 2);
      g.stroke();

      // 5. Label (art or generated text label)
      const lRad = Rd * 0.3;
      g.save();
      g.beginPath();
      g.arc(cx, cy, lRad, 0, Math.PI * 2);
      g.clip();
      if (artImg) {
        const a = artImg.width / artImg.height;
        let sw = artImg.width;
        let sh = artImg.height;
        let sx = 0;
        let sy = 0;
        if (a > 1) {
          sw = artImg.height;
          sx = (artImg.width - sw) / 2;
        } else {
          sh = artImg.width;
          sy = (artImg.height - sh) / 2;
        }
        g.drawImage(artImg, sx, sy, sw, sh, cx - lRad, cy - lRad, lRad * 2, lRad * 2);
      } else {
        const lCanvas = document.createElement("canvas");
        drawLabelCanvas(lCanvas, null, title, artist, { size: 512, spindleR: 7, spindleColor: "#171716", border: false });
        g.drawImage(lCanvas, cx - lRad, cy - lRad, lRad * 2, lRad * 2);
      }
      g.restore();

      // 6. Center spindle
      g.fillStyle = "#e8e7e3";
      g.beginPath();
      g.arc(cx, cy, 4, 0, Math.PI * 2);
      g.fill();
    }
  }, [dim, platR, Rd, hasDisc, bandSig, artImg, artist, title]);

  // Draw static non-rotating sheen overlay once
  useEffect(() => {
    const c = sheenRef.current;
    if (!c) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const px = Math.round(dim * dpr);
    c.width = px;
    c.height = px;
    const g = c.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, dim, dim);
    if (!hasDisc) return;

    const sheen = makeSheenTex(0.5);
    const src = sheen.image as HTMLCanvasElement;
    const gRad = Rd * 0.995;
    g.save();
    g.globalAlpha = 0.16;
    g.beginPath();
    g.arc(dim / 2, dim / 2, gRad, 0, Math.PI * 2);
    g.clip();
    g.drawImage(src, dim / 2 - gRad, dim / 2 - gRad, gRad * 2, gRad * 2);
    g.restore();
    sheen.dispose();
  }, [dim, Rd, hasDisc]);

  useEffect(() => {
    if (!visible) return;
    let raf = 0;
    let last = performance.now();

    const tick = (now: number) => {
      const dt = Math.max(0, Math.min((now - last) / 1000, 0.05));
      last = now;

      const sp = spin.current;
      const target = playing && hasDisc ? RPM : 0;
      sp.speed += (target - sp.speed) * Math.min(1, dt * (target ? 1.8 : 3));
      if (target === 0 && Math.abs(sp.speed) < 0.001) sp.speed = 0;
      if (!sp.scrubbing) sp.angle += sp.speed * dt;

      if (rotRef.current) {
        rotRef.current.style.transform = `rotate(${sp.angle}rad)`;
      }

      if (Math.abs(sp.speed) > 0 || sp.scrubbing || target > 0) {
        raf = requestAnimationFrame(tick);
      }
    };

    if (rotRef.current) {
      rotRef.current.style.transform = `rotate(${spin.current.angle}rad)`;
    }
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [visible, playing, hasDisc, spin]);

  // Canvases stay mounted (so they're already drawn) and are only hidden
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        pointerEvents: "none",
        visibility: visible ? "visible" : "hidden",
      }}
    >
      <canvas
        ref={rotRef}
        style={{
          width: dim,
          height: dim,
          willChange: "transform",
        }}
      />
      <canvas
        ref={sheenRef}
        style={{
          position: "absolute",
          width: dim,
          height: dim,
        }}
      />
    </div>
  );
}

function World(p: WorldProps & { active: boolean; onFlatIdleChange: FlatIdleHandler }) {
  const { size } = useThree();
  const R = platterRadius(size.width, size.height);
  const camProg = useRef(0);

  return (
    <>
      <CameraRig away={p.away} hudRef={p.hudRef} prog={camProg} />
      <color attach="background" args={["#e8e7e3"]} />
      <ambientLight intensity={1.5} />
      <directionalLight position={[-300, 400, 300]} intensity={3.1} />
      <Faceplate R={R} />
      <Deck R={R} camProg={camProg} {...p} />
    </>
  );
}

export default function Scene({ active, away = false, hudRef, invalidateRef, ...p }: WorldProps & { active: boolean }) {
  const [flatIdle, setFlatIdle] = useState(false);
  const [hasDisc, setHasDisc] = useState(false);
  const [idleKey, setIdleKey] = useState<string | null>(null);

  const handleFlatIdleChange: FlatIdleHandler = (nextFlatIdle, nextHasDisc, key) => {
    setFlatIdle(nextFlatIdle);
    setHasDisc(nextHasDisc);
    setIdleKey(key);
  };

  return (
    <>
      <Canvas
        flat
        dpr={[1, 2]}
        frameloop="demand"
        camera={{ fov: 1, position: [0, 0, 40000], near: 1000, far: 60000 }}
        style={{ position: "absolute", inset: 0 }}
      >
        <World
          {...p}
          active={active}
          away={away}
          hudRef={hudRef}
          invalidateRef={invalidateRef}
          onFlatIdleChange={handleFlatIdleChange}
        />
      </Canvas>
      <FlatSpinner
        // idleKey guard: ignore a stale "idle" report left over from the previous track
        visible={flatIdle && idleKey === p.trackKey && !away}
        playing={p.playing}
        hasDisc={hasDisc}
        spin={p.spin}
        bandFracs={p.bandFracs}
        art={p.art}
        artist={p.artist}
        title={p.title}
      />
    </>
  );
}
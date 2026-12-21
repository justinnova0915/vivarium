import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";

export type Spin = { angle: number; speed: number; scrubbing: boolean };
export const platterRadius = (w: number, h: number) => Math.min(w, h) * 0.34;

const DEPTH = 14;
const PLATTER_TOP = -9;
const LIFT = 170;
const RPM = (100 / 3) * (Math.PI / 30); // 33 1/3 rpm in rad/s
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const easeIn = (t: number) => t * t * t;
const out = (t: number) => 1 - Math.pow(1 - t, 3);

/* ---------- textures ---------- */
function grooveTex(bandFracs: number[]) {
  const c = document.createElement("canvas");
  c.width = c.height = 1024;
  const g = c.getContext("2d")!;
  g.fillStyle = "#101010";
  g.fillRect(0, 0, 1024, 1024);

  const rInner = 190;
  const rOuter = 500;
  const span = rOuter - rInner;

  for (let r = rInner; r < rOuter; r += 2.2) {
    const h = Math.abs(Math.sin(r * 12.9898) * 43758.5453) % 1;
    g.strokeStyle = `rgba(255,255,255,${0.025 + 0.04 * h})`;
    g.beginPath();
    g.arc(512, 512, r, 0, 7);
    g.stroke();
  }

  // Real proportional silent track bands: track 01 starts at the outer edge and spirals inward
  if (bandFracs.length > 0) {
    g.strokeStyle = "rgba(0,0,0,0.88)";
    g.lineWidth = 5;
    for (const f of bandFracs) {
      if (f <= 0 || f >= 1) continue;
      const r = rOuter - f * span;
      g.beginPath();
      g.arc(512, 512, r, 0, 7);
      g.stroke();
    }
  }

  const t = new THREE.CanvasTexture(c);
  t.anisotropy = 8;
  return t;
}

function sheenTex() {
  const c = document.createElement("canvas");
  c.width = c.height = 512;
  const g = c.getContext("2d")!;
  const k = g.createConicGradient(0, 256, 256);
  const stops: [number, number][] = [[0, 0], [0.08, 0.5], [0.16, 0], [0.5, 0], [0.58, 0.5], [0.66, 0], [1, 0]];
  stops.forEach(([p, a]) => k.addColorStop(p, `rgba(255,255,255,${a})`));
  g.fillStyle = k;
  g.fillRect(0, 0, 512, 512);
  return new THREE.CanvasTexture(c);
}

// platter top: strobe dots + fine ticks printed on the rim
function platterTex() {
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
  const t = new THREE.CanvasTexture(c);
  t.anisotropy = 8;
  return t;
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

// plain "test pressing" label for tracks that have no real art anywhere
function labelTex(artist: string, title: string) {
  const c = document.createElement("canvas");
  c.width = c.height = 512;
  const g = c.getContext("2d")!;
  g.fillStyle = "#ecebe6";
  g.fillRect(0, 0, 512, 512);
  g.fillStyle = "#171716";
  g.font = "600 30px 'Helvetica Neue', Arial, sans-serif";
  g.textAlign = "center";
  g.textBaseline = "middle";
  arcText(g, title, 190, -Math.PI / 2, false);
  if (artist) {
    g.font = "400 26px 'Helvetica Neue', Arial, sans-serif";
    arcText(g, artist, 190, Math.PI / 2, true);
  }
  g.beginPath();
  g.arc(256, 256, 7, 0, 7);
  g.fill();
  return new THREE.CanvasTexture(c);
}

function useTex(url: string | null) {
  const [t, setT] = useState<THREE.Texture | null>(null);
  useEffect(() => {
    if (!url) {
      setT(null);
      return;
    }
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
      if (a > 1) tex.repeat.set(1 / a, 1); // centre-crop wide images to a square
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
};

/* ---------- faceplate with a stepped, machined well ---------- */
function Faceplate({ R }: { R: number }) {
  const { size } = useThree();
  const geo = useMemo(() => {
    const w = size.width, h = size.height;
    const s = new THREE.Shape();
    s.moveTo(-w / 2, -h / 2);
    s.lineTo(w / 2, -h / 2);
    s.lineTo(w / 2, h / 2);
    s.lineTo(-w / 2, h / 2);
    s.closePath();
    const hole = new THREE.Path();
    hole.absarc(0, 0, R, 0, Math.PI * 2, true);
    s.holes.push(hole);
    return new THREE.ExtrudeGeometry(s, { depth: DEPTH, bevelEnabled: false, curveSegments: 160 });
  }, [size.width, size.height, R]);

  useEffect(() => () => geo.dispose(), [geo]);

  return (
    <group>
      <mesh geometry={geo} position={[0, 0, -DEPTH]} castShadow receiveShadow>
        <meshStandardMaterial color="#e8e7e3" roughness={0.9} />
      </mesh>
      <mesh position={[0, 0, -DEPTH]} receiveShadow>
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
  spin,
  playing,
  trackKey,
  instantSeatKey,
  bandFracs = [],
  art,
  artist,
  title,
  onSeated,
}: WorldProps & { R: number }) {
  const plat = useRef<THREE.Group>(null!);
  const lift = useRef<THREE.Group>(null!);
  const rot = useRef<THREE.Group>(null!);
  const label = useRef<THREE.MeshStandardMaterial>(null!);
  const s = useRef({
    key: null as string | null,
    phase: "idle" as "idle" | "lift" | "drop" | "eject",
    t: 0,
    has: false,
  });

  const bandSig = bandFracs.map((f) => f.toFixed(4)).join(",");
  const tex = useMemo(() => grooveTex(bandFracs), [bandSig]); // eslint-disable-line react-hooks/exhaustive-deps
  const sheen = useMemo(sheenTex, []);
  const pTex = useMemo(platterTex, []);
  const artTex = useTex(art);
  const txtTex = useMemo(() => labelTex(artist, title), [artist, title]);

  useEffect(() => () => tex.dispose(), [tex]);
  useEffect(() => () => {
    sheen.dispose();
    pTex.dispose();
  }, [sheen, pTex]);
  useEffect(() => () => txtTex.dispose(), [txtTex]);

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
        st.phase = st.has ? "eject" : "idle";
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

    let x = 0, y = 0, z = 0, tilt = 0, sc = 1;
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
      const k = ease(Math.min(st.t, 1));
      z = k * LIFT;
      tilt = k * 0.18;
      sc = 1 + (z / LIFT) * 0.06;
      if (st.t >= 1) {
        spin.current.angle = 0;
        st.phase = "drop";
        st.t = 0;
      }
    } else if (st.phase === "drop") {
      st.t += dt / 0.6;
      const k = out(Math.min(st.t, 1));
      z = (1 - k) * LIFT;
      tilt = (1 - k) * 0.18;
      sc = 1 + (z / LIFT) * 0.06;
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

    const sp = spin.current;
    const target = playing && st.phase === "idle" && st.has ? RPM : 0;
    sp.speed += (target - sp.speed) * Math.min(1, dt * (target ? 1.8 : 3));
    if (!sp.scrubbing) sp.angle += sp.speed * dt;

    lift.current.visible = st.has;
    lift.current.position.set(x, y, base + z);
    lift.current.rotation.x = tilt;
    lift.current.scale.setScalar(sc);
    rot.current.rotation.z = -sp.angle;
    plat.current.rotation.z = -sp.angle;

    if (justSeated) onSeated();
  });

  return (
    <>
      <group ref={plat}>
        <mesh position={[0, 0, (PLATTER_TOP - DEPTH) / 2]} rotation={[Math.PI / 2, 0, 0]} castShadow receiveShadow>
          <cylinderGeometry args={[platR, platR, PLATTER_TOP + DEPTH, 160]} />
          <meshStandardMaterial color="#bdbcb7" roughness={0.9} />
        </mesh>
        <mesh position={[0, 0, PLATTER_TOP + 0.02]} receiveShadow>
          <circleGeometry args={[platR, 160]} />
          <meshStandardMaterial map={pTex} roughness={0.9} />
        </mesh>
      </group>

      <group ref={lift}>
        <group ref={rot}>
          <mesh castShadow receiveShadow rotation={[Math.PI / 2, 0, 0]}>
            <cylinderGeometry args={[Rd, Rd, 3, 128]} />
            <meshStandardMaterial color="#101010" roughness={0.5} />
          </mesh>
          <mesh position={[0, 0, 1.52]}>
            <circleGeometry args={[Rd * 0.995, 128]} />
            <meshStandardMaterial map={tex} roughness={0.4} />
          </mesh>
          <mesh position={[0, 0, 1.55]}>
            <ringGeometry args={[Rd * 0.982, Rd * 0.995, 128]} />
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
          <circleGeometry args={[Rd * 0.995, 128]} />
          <meshBasicMaterial map={sheen} transparent opacity={0.16} depthWrite={false} />
        </mesh>
      </group>
    </>
  );
}

function World(p: WorldProps) {
  const { size } = useThree();
  const R = platterRadius(size.width, size.height);
  const b = Math.max(size.width, size.height) * 0.8;
  return (
    <>
      <color attach="background" args={["#e8e7e3"]} />
      <ambientLight intensity={1.5} />
      <directionalLight
        position={[-300, 400, 300]}
        intensity={3.1}
        castShadow
        shadow-mapSize={[2048, 2048]}
        shadow-bias={-0.0004}
        shadow-normalBias={0.6}
        shadow-camera-left={-b}
        shadow-camera-right={b}
        shadow-camera-top={b}
        shadow-camera-bottom={-b}
        shadow-camera-near={1}
        shadow-camera-far={1500}
      />
      <Faceplate R={R} />
      <Deck R={R} {...p} />
    </>
  );
}

export default function Scene({ active, ...p }: WorldProps & { active: boolean }) {
  return (
    <Canvas
      flat
      orthographic
      shadows
      dpr={[1, 2]}
      frameloop={active ? "always" : "demand"}
      camera={{ position: [0, 0, 500], zoom: 1, near: 0.1, far: 1000 }}
      style={{ position: "absolute", inset: 0 }}
    >
      <World {...p} />
    </Canvas>
  );
}
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { useMemo, useRef } from "react";
import * as THREE from "three";

export type Spin = { angle: number; speed: number; scrubbing: boolean };
export const platterRadius = (w: number, h: number) => Math.min(w, h) * 0.34;

const DEPTH = 16;
const LIFT = 170;
const RPM = (100 / 3) * (Math.PI / 30); // 33 1/3 rpm in rad/s
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const out = (t: number) => 1 - Math.pow(1 - t, 3);

function grooveTex() {
  const c = document.createElement("canvas");
  c.width = c.height = 1024;
  const g = c.getContext("2d")!;
  g.fillStyle = "#101010";
  g.fillRect(0, 0, 1024, 1024);
  for (let r = 186; r < 502; r += 2.0) {
    g.strokeStyle = `rgba(255,255,255,${0.022 + 0.045 * Math.random()})`;
    g.beginPath();
    g.arc(512, 512, r, 0, 7);
    g.stroke();
  }
  g.strokeStyle = "rgba(0,0,0,.85)";
  g.lineWidth = 4;
  for (const r of [300, 368, 438]) {
    g.beginPath();
    g.arc(512, 512, r, 0, 7);
    g.stroke();
  }
  const t = new THREE.CanvasTexture(c);
  t.anisotropy = 8;
  return t;
}

function sheenTex() {
  const c = document.createElement("canvas");
  c.width = c.height = 512;
  const g = c.getContext("2d")!;
  const k = g.createConicGradient(0.4, 256, 256);
  const stops: [number, number][] = [[0, 0], [0.07, 0.55], [0.15, 0], [0.5, 0], [0.57, 0.55], [0.65, 0], [1, 0]];
  stops.forEach(([p, a]) => k.addColorStop(p, `rgba(255,255,255,${a})`));
  g.fillStyle = k;
  g.fillRect(0, 0, 512, 512);
  return new THREE.CanvasTexture(c);
}

type WorldProps = {
  spin: React.MutableRefObject<Spin>;
  playing: boolean;
  hue: number | null;
  trackKey: string | null;
  onSeated: () => void;
};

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
    return new THREE.ExtrudeGeometry(s, { depth: DEPTH, bevelEnabled: false, curveSegments: 128 });
  }, [size.width, size.height, R]);
  return (
    <group>
      <mesh geometry={geo} position={[0, 0, -DEPTH]} castShadow receiveShadow>
        <meshStandardMaterial color="#ecebe6" roughness={0.92} />
      </mesh>
      <mesh position={[0, 0, -DEPTH]} receiveShadow>
        <circleGeometry args={[R, 128]} />
        <meshStandardMaterial color="#d8d7d1" roughness={0.96} />
      </mesh>
    </group>
  );
}

function Vinyl({ R, spin, playing, hue, trackKey, onSeated }: WorldProps & { R: number }) {
  const lift = useRef<THREE.Group>(null!);
  const rot = useRef<THREE.Group>(null!);
  const label = useRef<THREE.MeshStandardMaterial>(null!);
  const s = useRef({ key: null as string | null, phase: "idle" as "idle" | "lift" | "drop", t: 0, has: false });
  const tex = useMemo(grooveTex, []);
  const sheen = useMemo(sheenTex, []);
  const Rd = R * 0.94;
  const base = -DEPTH + 2;

  useFrame((_, dtRaw) => {
    const dt = Math.min(dtRaw, 0.05);
    const st = s.current;
    const setLabel = () => label.current.color.setHSL((hue ?? 0) / 360, 0.42, 0.56);

    if (trackKey !== st.key) {
      st.key = trackKey;
      st.t = 0;
      if (trackKey === null) {
        st.has = false;
        st.phase = "idle";
      } else if (st.has) {
        st.phase = "lift";
      } else {
        setLabel();
        st.has = true;
        st.phase = "drop";
      }
    }

    let z = 0, tilt = 0;
    if (st.phase === "lift") {
      st.t += dt / 0.5;
      const k = ease(Math.min(st.t, 1));
      z = k * LIFT;
      tilt = k * 0.18;
      if (st.t >= 1) {
        setLabel();
        spin.current.angle = 0;
        st.phase = "drop";
        st.t = 0;
      }
    } else if (st.phase === "drop") {
      st.t += dt / 0.6;
      const k = out(Math.min(st.t, 1));
      z = (1 - k) * LIFT;
      tilt = (1 - k) * 0.18;
      if (st.t >= 1) {
        st.phase = "idle";
        onSeated();
      }
    }

    const sp = spin.current;
    const target = playing && st.phase === "idle" && st.has ? RPM : 0;
    sp.speed += (target - sp.speed) * Math.min(1, dt * (target ? 1.8 : 3));
    if (!sp.scrubbing) sp.angle += sp.speed * dt;

    lift.current.visible = st.has;
    lift.current.position.z = base + z;
    lift.current.rotation.x = tilt;
    lift.current.scale.setScalar(1 + (z / LIFT) * 0.06);
    rot.current.rotation.z = -sp.angle;
  });

  return (
    <group ref={lift}>
      <group ref={rot}>
        <mesh castShadow receiveShadow rotation={[Math.PI / 2, 0, 0]}>
          <cylinderGeometry args={[Rd, Rd, 3, 96]} />
          <meshStandardMaterial color="#101010" roughness={0.5} />
        </mesh>
        <mesh position={[0, 0, 1.52]}>
          <circleGeometry args={[Rd * 0.995, 96]} />
          <meshStandardMaterial map={tex} roughness={0.38} />
        </mesh>
        <mesh position={[0, 0, 1.6]}>
          <circleGeometry args={[Rd * 0.3, 64]} />
          <meshStandardMaterial ref={label} color="#ff4f1f" roughness={0.82} />
        </mesh>
        {/* finer label index ring + marker tick */}
        <mesh position={[0, 0, 1.68]}>
          <ringGeometry args={[Rd * 0.285, Rd * 0.292, 64]} />
          <meshBasicMaterial color="#171716" transparent opacity={0.18} />
        </mesh>
        <mesh position={[Rd * 0.145, 0, 1.72]}>
          <planeGeometry args={[Rd * 0.22, 1.8]} />
          <meshBasicMaterial color="#171716" transparent opacity={0.75} />
        </mesh>
        <mesh position={[0, 0, 2]} rotation={[Math.PI / 2, 0, 0]}>
          <cylinderGeometry args={[3.5, 3.5, 6, 24]} />
          <meshStandardMaterial color="#ecebe6" roughness={0.5} />
        </mesh>
      </group>
      {/* static light sheen */}
      <mesh position={[0, 0, 1.9]}>
        <circleGeometry args={[Rd * 0.995, 96]} />
        <meshBasicMaterial map={sheen} transparent opacity={0.18} depthWrite={false} />
      </mesh>
    </group>
  );
}

function World(p: WorldProps) {
  const { size } = useThree();
  const R = platterRadius(size.width, size.height);
  return (
    <>
      <color attach="background" args={["#ecebe6"]} />
      <ambientLight intensity={1.35} />
      <directionalLight
        position={[-280, 380, 340]}
        intensity={1.1}
        castShadow
        shadow-mapSize={[2048, 2048]}
        shadow-camera-left={-1500}
        shadow-camera-right={1500}
        shadow-camera-top={1500}
        shadow-camera-bottom={-1500}
        shadow-camera-near={1}
        shadow-camera-far={1500}
        shadow-bias={-0.0005}
      />
      <Faceplate R={R} />
      <Vinyl R={R} {...p} />
    </>
  );
}

export default function Scene({ active, ...p }: WorldProps & { active: boolean }) {
  return (
    <Canvas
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
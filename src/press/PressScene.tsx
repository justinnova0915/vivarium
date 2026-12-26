import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import {
  drawGrooveCanvas,
  drawLabelCanvas,
  easeInOutCubic,
  easeOutCubic,
  makeSheenTex,
  prefersReducedMotion,
} from "../lib/media";
import { platterRadius } from "../scene/Scene";
import type { PressState } from "./usePress";

const FOV = 28;
const T_DISC_IN = 0.55; // vinyl slides in from right and seats on spindle
const T_LOCK_START = 0.5; // clamps + gantry begin locking
const T_LOCK_END = 1.1; // fully locked and spinning
const T_RELEASE = 0.7; // gantry slides back up + clamps retract
const T_STAMP = 1.25; // center label stamps down onto spindle
const T_ARRIVE = 1.7; // single sleeve slides in from right
const T_INSERT = 2.45; // record slides into sleeve
const T_CENTRE = 2.8; // sleeved record glides to center
const T_FLY = 3.55; // exits left

const seg = (t: number, a: number, b: number) =>
  Math.max(0, Math.min(1, (t - a) / (b - a)));

type Props = {
  state: PressState;
  artUrl: string | null;
  visible: boolean;
  skip: number;
  onDone: () => void;
};

function useImage(url: string | null) {
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  useEffect(() => {
    setImg(null);
    if (!url) return;
    let dead = false;
    const i = new Image();
    i.onload = () => !dead && setImg(i);
    i.src = url;
    return () => {
      dead = true;
    };
  }, [url]);
  return img;
}

function canvasTex(size: number, draw: (c: HTMLCanvasElement) => void) {
  const c = document.createElement("canvas");
  c.width = c.height = size;
  draw(c);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

function rectTex(w: number, h: number, draw: (c: HTMLCanvasElement) => void) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  draw(c);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

/** Small recessed hex socket screw for industrial detailing */
function HexBolt({
  position,
  radius = 4.2,
  height = 2.4,
}: {
  position: [number, number, number];
  radius?: number;
  height?: number;
}) {
  return (
    <group position={position}>
      {/* Countersunk washer ring */}
      <mesh rotation={[Math.PI / 2, 0, 0]} receiveShadow>
        <cylinderGeometry args={[radius * 1.45, radius * 1.45, 0.8, 24]} />
        <meshStandardMaterial color="#8f8e88" metalness={0.45} roughness={0.4} />
      </mesh>
      {/* Bolt head */}
      <mesh position={[0, 0, height * 0.4]} rotation={[Math.PI / 2, 0, 0]} castShadow>
        <cylinderGeometry args={[radius, radius, height, 6]} />
        <meshStandardMaterial color="#3c3c39" metalness={0.55} roughness={0.35} />
      </mesh>
      {/* Recessed inner socket */}
      <mesh position={[0, 0, height * 0.92]} rotation={[Math.PI / 2, 0, 0]}>
        <cylinderGeometry args={[radius * 0.48, radius * 0.48, 0.4, 6]} />
        <meshBasicMaterial color="#181817" />
      </mesh>
    </group>
  );
}

function World({ state, artUrl, visible, skip, onDone }: Props) {
  const { camera, size } = useThree();
  const R = platterRadius(size.width, size.height);
  const Rd = R * 0.88;
  const bedHalf = R * 1.18;
  const railX = bedHalf * 0.9;
  const railLen = bedHalf * 1.78;
  const img = useImage(artUrl);

  const grooves = useMemo(
    () =>
      canvasTex(1024, (c) =>
        drawGrooveCanvas(c, [], {
          size: 1024,
          rIn: 190,
          rOut: 500,
          bandAlpha: 0.9,
          rim: false,
        })
      ),
    []
  );
  const coreTex = useMemo(
    () =>
      canvasTex(512, (c) => {
        const g = c.getContext("2d")!;
        g.fillStyle = "#1a1a18";
        g.beginPath();
        g.arc(256, 256, 256, 0, Math.PI * 2);
        g.fill();
        g.strokeStyle = "rgba(255,255,255,0.08)";
        g.lineWidth = 2;
        g.beginPath();
        g.arc(256, 256, 224, 0, Math.PI * 2);
        g.stroke();
        g.beginPath();
        g.arc(256, 256, 152, 0, Math.PI * 2);
        g.stroke();
        for (let i = 0; i < 12; i++) {
          const a = (i / 12) * Math.PI * 2;
          g.strokeStyle = i === 0 ? "#ff4f1f" : "rgba(255,255,255,0.22)";
          g.lineWidth = i === 0 ? 6 : 3;
          g.beginPath();
          g.moveTo(256 + Math.cos(a) * 165, 256 + Math.sin(a) * 165);
          g.lineTo(256 + Math.cos(a) * 215, 256 + Math.sin(a) * 215);
          g.stroke();
        }
        g.strokeStyle = "rgba(255,255,255,0.32)";
        g.lineWidth = 4;
        g.beginPath();
        g.arc(256, 256, 190, Math.PI * 0.85, Math.PI * 1.15);
        g.stroke();
      }),
    []
  );

  const sheen = useMemo(() => makeSheenTex(0.55), []);

  const label = useMemo(
    () =>
      canvasTex(512, (c) =>
        drawLabelCanvas(c, null, state.title, state.artist, {
          size: 512,
          spindleR: 8,
          spindleColor: "#171716",
          border: false,
        })
      ),
    [state.title, state.artist]
  );

  const cover = useMemo(
    () =>
      canvasTex(1024, (c) => {
        const g = c.getContext("2d")!;
        g.fillStyle = "#dcdbd6";
        g.fillRect(0, 0, 1024, 1024);
        if (img) {
          const s = Math.min(img.width, img.height);
          g.drawImage(
            img,
            (img.width - s) / 2,
            (img.height - s) / 2,
            s,
            s,
            0,
            0,
            1024,
            1024
          );
        }
        g.strokeStyle = "rgba(23,23,22,.32)";
        g.lineWidth = 6;
        g.strokeRect(3, 3, 1018, 1018);
      }),
    [img]
  );
  const bedTex = useMemo(
    () =>
      canvasTex(2048, (c) => {
        const g = c.getContext("2d")!;
        g.fillStyle = "#dcdbd6";
        g.fillRect(0, 0, 2048, 2048);
        for (let y = 0; y < 2048; y += 2) {
          g.fillStyle =
            y % 4 === 0 ? "rgba(255,255,255,0.16)" : "rgba(23,23,22,0.025)";
          g.fillRect(0, y, 2048, 1);
        }
        g.strokeStyle = "rgba(23,23,22,0.22)";
        g.lineWidth = 4;
        g.strokeRect(18, 18, 2012, 2012);
        g.strokeStyle = "rgba(255,255,255,0.5)";
        g.lineWidth = 2;
        g.strokeRect(23, 23, 2002, 2002);
        g.strokeStyle = "rgba(23,23,22,0.09)";
        g.lineWidth = 2;
        g.beginPath();
        g.moveTo(1024, 52);
        g.lineTo(1024, 1996);
        g.moveTo(52, 1024);
        g.lineTo(1996, 1024);
        g.stroke();
        const m = 110;
        const l = 52;
        g.strokeStyle = "rgba(23,23,22,0.42)";
        g.lineWidth = 4;
        [
          [m, m, 1, 1],
          [2048 - m, m, -1, 1],
          [m, 2048 - m, 1, -1],
          [2048 - m, 2048 - m, -1, -1],
        ].forEach(([cx, cy, dx, dy]) => {
          g.beginPath();
          g.moveTo(cx, cy + dy * l);
          g.lineTo(cx, cy);
          g.lineTo(cx + dx * l, cy);
          g.stroke();
        });
        g.strokeStyle = "rgba(23,23,22,0.2)";
        g.lineWidth = 10;
        g.lineCap = "round";
        [Math.PI * 0.25, Math.PI * 0.75, -Math.PI * 0.75, -Math.PI * 0.25].forEach(
          (ang) => {
            g.beginPath();
            g.moveTo(1024 + Math.cos(ang) * 760, 1024 + Math.sin(ang) * 760);
            g.lineTo(1024 + Math.cos(ang) * 900, 1024 + Math.sin(ang) * 900);
            g.stroke();
          }
        );
        g.fillStyle = "rgba(23,23,22,0.55)";
        g.font = "600 22px ui-monospace, SFMono-Regular, Menlo, monospace";
        g.textBaseline = "top";
        g.fillText("VP-01 // PLATEN 300MM", 168, 66);
        g.fillText("FORCE 1.2T", 1740, 66);
        g.textBaseline = "bottom";
        g.fillText("FLAC · 48KHZ · 24BIT", 168, 1982);
        g.fillText("S/N 0026-VVR", 1740, 1982);
        g.fillStyle = "#ff4f1f";
        g.fillRect(1020, 100, 8, 28);
      }),
    []
  );
  const matTex = useMemo(
    () =>
      canvasTex(1024, (c) => {
        const g = c.getContext("2d")!;
        g.fillStyle = "#222220";
        g.fillRect(0, 0, 1024, 1024);

        for (let r = 80; r < 508; r += 6) {
          g.strokeStyle =
            r % 12 === 0 ? "rgba(255,255,255,0.035)" : "rgba(0,0,0,0.35)";
          g.lineWidth = 2;
          g.beginPath();
          g.arc(512, 512, r, 0, Math.PI * 2);
          g.stroke();
        }
        g.strokeStyle = "rgba(255,255,255,0.08)";
        g.lineWidth = 3;
        for (let i = 0; i < 60; i++) {
          const a = (i / 60) * Math.PI * 2;
          g.beginPath();
          g.moveTo(512 + Math.cos(a) * 476, 512 + Math.sin(a) * 476);
          g.lineTo(512 + Math.cos(a) * 494, 512 + Math.sin(a) * 494);
          g.stroke();
        }
      }),
    []
  );
  const gantryFaceTex = useMemo(
    () =>
      rectTex(1024, 96, (c) => {
        const g = c.getContext("2d")!;
        g.fillStyle = "#1d1d1b";
        g.fillRect(0, 0, 1024, 96);
        g.fillStyle = "rgba(255,255,255,0.12)";
        g.fillRect(0, 0, 1024, 3);
        g.fillStyle = "rgba(0,0,0,0.45)";
        g.fillRect(0, 93, 1024, 3);
        g.fillStyle = "#111110";
        g.fillRect(140, 38, 700, 20);
        g.strokeStyle = "rgba(255,255,255,0.12)";
        g.lineWidth = 2;
        g.strokeRect(140, 38, 700, 20);
        g.fillStyle = "rgba(255,255,255,0.28)";
        for (let i = 0; i <= 10; i++) {
          const tx = 140 + (i / 10) * 700;
          g.fillRect(tx - 1, i % 5 === 0 ? 24 : 30, 2, i % 5 === 0 ? 10 : 5);
        }
        g.fillStyle = "rgba(235,234,228,0.68)";
        g.font = "600 13px ui-monospace, SFMono-Regular, Menlo, monospace";
        g.textBaseline = "middle";
        g.fillText("DIE HEAD", 48, 48);
        g.fillText("LOCK", 872, 48);
      }),
    []
  );

  const crack = useMemo(() => {
    const pts = [
      [0, 0.99],
      [0.07, 0.62],
      [-0.06, 0.36],
      [0.09, 0.12],
      [0.01, -0.15],
      [0.18, -0.48],
      [0.12, -0.99],
    ];
    return new THREE.TubeGeometry(
      new THREE.CatmullRomCurve3(
        pts.map(([x, y]) => new THREE.Vector3(x * Rd, y * Rd, 0)),
        false,
        "catmullrom",
        0
      ),
      64,
      1.8,
      4
    );
  }, [Rd]);

  useEffect(
    () => () => {
      grooves.dispose();
      coreTex.dispose();
      sheen.dispose();
      bedTex.dispose();
      matTex.dispose();
      gantryFaceTex.dispose();
    },
    [grooves, coreTex, sheen, bedTex, matTex, gantryFaceTex]
  );
  useEffect(() => () => label.dispose(), [label]);
  useEffect(() => () => cover.dispose(), [cover]);
  useEffect(() => () => crack.dispose(), [crack]);

  useEffect(() => {
    const persp = camera as THREE.PerspectiveCamera;
    const z = size.height / 2 / Math.tan(THREE.MathUtils.degToRad(FOV / 2));
    persp.fov = FOV;
    persp.position.set(0, 0, z);
    persp.near = 10;
    persp.far = z + 4000;
    persp.updateProjectionMatrix();
  }, [camera, size.height]);

  const gantryRef = useRef<THREE.Group>(null!);
  const headCarriageRef = useRef<THREE.Group>(null!);
  const progressBarRef = useRef<THREE.Mesh>(null!);
  const recordGroupRef = useRef<THREE.Group>(null!);
  const vinylSpinRef = useRef<THREE.Group>(null!);
  const stampRef = useRef<THREE.Mesh>(null!);
  const sleeveRef = useRef<THREE.Group>(null!);
  const crackRef = useRef<THREE.Mesh>(null!);
  const clampRefs = useRef<(THREE.Group | null)[]>([]);
  const anim = useRef({ stage: "", t: 0, spin: 0, done: false, skip });
  const clampAngles = useMemo(
    () => [Math.PI * 0.25, Math.PI * 0.75, -Math.PI * 0.75, -Math.PI * 0.25],
    []
  );

  const gantryW = railX * 2 + 28;
  const barW = gantryW * (700 / 1024) - 8;
  const barCenterOffset = gantryW * ((140 + 350) / 1024 - 0.5);

  useFrame((frame, dtRaw) => {
    const dt = Math.min(dtRaw, 0.05);
    const s = anim.current;
    const reduced = prefersReducedMotion();

    if (s.stage !== state.stage) {
      s.stage = state.stage;
      s.t = 0;
      s.done = false;
      s.skip = skip;
    }

    if (state.stage !== "ready" || visible) s.t += dt;
    const ready = state.stage === "ready";
    const pressing = state.stage === "pressing";
    const errored = state.stage === "error";
    const t = ready && (reduced || skip !== s.skip) ? T_FLY + 1 : s.t;
    const parkY = bedHalf * 0.72;
    let lock = 0;
    if (pressing) lock = easeInOutCubic(seg(t, T_LOCK_START, T_LOCK_END));
    else if (ready) lock = 1 - easeInOutCubic(seg(t, 0, T_RELEASE));
    else if (errored) lock = 1 - easeInOutCubic(seg(t, 0, 0.55));
    gantryRef.current.position.y = parkY * (1 - lock);
    const breathe =
      pressing && !reduced ? Math.sin(frame.clock.elapsedTime * 3.5) * 0.6 * lock : 0;
    gantryRef.current.position.z = 38 - lock * 6 + breathe;
    const headX =
      pressing
        ? Rd * 0.92 - Math.min(1, Math.max(0, state.progress)) * (Rd * 0.6)
        : Rd * 0.92;
    headCarriageRef.current.position.x = headX;
    headCarriageRef.current.visible = pressing;

    const barFrac = pressing ? Math.max(0.02, state.progress) : ready ? 1 : 0;
    progressBarRef.current.scale.x = Math.max(0.001, barFrac);
    progressBarRef.current.position.x =
      barCenterOffset - (barW * (1 - barFrac)) / 2;
    progressBarRef.current.visible = pressing || ready;
    const clampDist = R * 0.96 + (1 - lock) * R * 0.12;
    clampAngles.forEach((ang, i) => {
      const grp = clampRefs.current[i];
      if (!grp) return;
      grp.position.set(
        Math.cos(ang) * clampDist,
        Math.sin(ang) * clampDist,
        15
      );
    });
    const showRecord = pressing || ready || errored;
    recordGroupRef.current.visible = showRecord;
    crackRef.current.visible = errored;

    if (pressing && showRecord) {
      s.spin += dt * (0.6 + lock * 1.8);
      vinylSpinRef.current.rotation.z = -s.spin;
    }
    const enterP = pressing ? (reduced ? 1 : seg(t, 0, T_DISC_IN)) : 1;
    const enterK = easeOutCubic(enterP);
    const enterX = pressing ? (1 - enterK) * (size.width / 2 + R * 1.8) : 0;
    recordGroupRef.current.position.z = 5.5 + (1 - enterK) * 44;
    const stampP = ready ? seg(t, T_RELEASE, T_STAMP) : 0;
    const stampK = easeInOutCubic(stampP);
    stampRef.current.visible = ready && t >= T_RELEASE;
    stampRef.current.position.z = 11 + (1 - stampK) * 140;
    stampRef.current.scale.setScalar(0.92 + stampK * 0.08);
    const arrive = ready ? easeOutCubic(seg(t, T_STAMP, T_ARRIVE)) : 0;
    const insert = ready ? easeInOutCubic(seg(t, T_ARRIVE, T_INSERT)) : 0;
    const centre = ready ? easeInOutCubic(seg(t, T_INSERT, T_CENTRE)) : 0;
    const fly = ready ? seg(t, T_CENTRE + 0.15, T_FLY) : 0;

    const parkX = Math.min(R * 2.05, size.width / 2 - R * 0.9);
    const flyX = -fly * fly * fly * (size.width / 2 + R * 3.2);

    sleeveRef.current.visible = ready && t >= T_STAMP;
    const sx = parkX + (1 - arrive) * size.width - centre * parkX + flyX;
    sleeveRef.current.position.set(sx, 0, 26);
    sleeveRef.current.rotation.z = fly * 0.18;

    recordGroupRef.current.position.x =
      pressing ? enterX : insert * parkX - centre * parkX + flyX;
    recordGroupRef.current.visible = showRecord && (!ready || insert < 0.99);

    if (ready && t > T_FLY && !s.done) {
      s.done = true;
      onDone();
    }
  });

  const b = Math.max(size.width, size.height);
  const sleeveW = Rd * 2.12;
  const boltOff = bedHalf - 16;

  return (
    <>
      <color attach="background" args={["#e8e7e3"]} />
      <ambientLight intensity={1.35} />
      <directionalLight
        position={[-320, 420, 620]}
        intensity={2.5}
        castShadow
        shadow-mapSize={[2048, 2048]}
        shadow-bias={-0.0004}
        shadow-normalBias={0.8}
        shadow-camera-left={-b}
        shadow-camera-right={b}
        shadow-camera-top={b}
        shadow-camera-bottom={-b}
        shadow-camera-far={3000}
      />
      <directionalLight position={[320, -240, 260]} intensity={0.45} />

      {/* Floor shadow catcher */}
      <mesh position={[0, 0, -24]} receiveShadow>
        <planeGeometry args={[b * 4, b * 4]} />
        <shadowMaterial transparent opacity={0.18} />
      </mesh>

      {/* Square machined press chassis */}
      <mesh position={[0, 0, -10]} castShadow receiveShadow>
        <boxGeometry args={[bedHalf * 2, bedHalf * 2, 20]} />
        <meshStandardMaterial color="#b9b8b2" metalness={0.15} roughness={0.65} />
      </mesh>
      <mesh position={[0, 0, 0.2]} receiveShadow>
        <planeGeometry args={[bedHalf * 2 - 4, bedHalf * 2 - 4]} />
        <meshStandardMaterial map={bedTex} roughness={0.84} metalness={0.05} />
      </mesh>

      {/* Four corner chassis hex bolts */}
      <HexBolt position={[-boltOff, boltOff, 0.5]} radius={4.5} />
      <HexBolt position={[boltOff, boltOff, 0.5]} radius={4.5} />
      <HexBolt position={[-boltOff, -boltOff, 0.5]} radius={4.5} />
      <HexBolt position={[boltOff, -boltOff, 0.5]} radius={4.5} />

      {/* Stepped machined platen bezel & ribbed rubber mat */}
      <mesh position={[0, 0, 1.0]} rotation={[Math.PI / 2, 0, 0]} receiveShadow>
        <cylinderGeometry args={[R * 0.99, R * 1.01, 2.0, 128]} />
        <meshStandardMaterial color="#b2b1ab" metalness={0.35} roughness={0.45} />
      </mesh>
      <mesh position={[0, 0, 1.6]} rotation={[Math.PI / 2, 0, 0]} receiveShadow>
        <cylinderGeometry args={[R * 0.95, R * 0.95, 1.6, 128]} />
        <meshStandardMaterial map={matTex} roughness={0.94} />
      </mesh>
      <mesh position={[0, 0, 2.5]}>
        <ringGeometry args={[R * 0.945, R * 0.97, 128]} />
        <meshBasicMaterial color="#686762" depthWrite={false} />
      </mesh>

      {/* Machined center spindle with collar */}
      <mesh position={[0, 0, 3.2]} rotation={[Math.PI / 2, 0, 0]} castShadow>
        <cylinderGeometry args={[11, 13, 2.6, 48]} />
        <meshStandardMaterial color="#9e9d97" metalness={0.55} roughness={0.32} />
      </mesh>
      <mesh position={[0, 0, 10.5]} rotation={[Math.PI / 2, 0, 0]} castShadow>
        <cylinderGeometry args={[4.8, 5.2, 16, 32]} />
        <meshStandardMaterial color="#d2d1cc" metalness={0.75} roughness={0.22} />
      </mesh>

      {/* Left & right precision cylindrical steel guide rails + flanged pillow blocks */}
      {[-railX, railX].map((x) => (
        <group key={x} position={[x, 0, 13]}>
          {/* Outer guide shaft */}
          <mesh rotation={[0, 0, 0]} castShadow receiveShadow>
            <cylinderGeometry args={[5.2, 5.2, railLen, 32]} />
            <meshStandardMaterial
              color="#c8c7c2"
              metalness={0.78}
              roughness={0.24}
            />
          </mesh>
          {/* Inner stabilizing rail */}
          <mesh
            position={[x < 0 ? 11 : -11, 0, -4]}
            castShadow
            receiveShadow
          >
            <cylinderGeometry args={[2.8, 2.8, railLen, 24]} />
            <meshStandardMaterial
              color="#7a7974"
              metalness={0.6}
              roughness={0.35}
            />
          </mesh>
          {/* Flanged end mounts */}
          {[-railLen / 2, railLen / 2].map((y) => (
            <group key={y} position={[0, y, -3]}>
              <mesh castShadow receiveShadow>
                <boxGeometry args={[30, 22, 18]} />
                <meshStandardMaterial
                  color="#262624"
                  metalness={0.2}
                  roughness={0.6}
                />
              </mesh>
              <mesh position={[0, 0, 10]} castShadow>
                <boxGeometry args={[18, 12, 4]} />
                <meshStandardMaterial
                  color="#4a4a46"
                  metalness={0.45}
                  roughness={0.4}
                />
              </mesh>
              <HexBolt position={[0, 0, 12.2]} radius={2.8} height={1.8} />
            </group>
          ))}
        </group>
      ))}

      {/* Four articulated radial jaw clamps */}
      {clampAngles.map((ang, i) => (
        <group
          key={i}
          ref={(el) => {
            clampRefs.current[i] = el;
          }}
          rotation={[0, 0, ang]}
        >
          {/* Anodized clamp body */}
          <mesh position={[8, 0, 0]} castShadow receiveShadow>
            <boxGeometry args={[24, 14, 10]} />
            <meshStandardMaterial
              color="#262624"
              metalness={0.25}
              roughness={0.55}
            />
          </mesh>
          {/* Inner chamfered rubber contact jaw */}
          <mesh position={[-5, 0, -1]} castShadow>
            <boxGeometry args={[6, 16, 8]} />
            <meshStandardMaterial color="#ff4f1f" roughness={0.6} />
          </mesh>
          {/* Pivot pin */}
          <mesh position={[11, 0, 5.5]} rotation={[Math.PI / 2, 0, 0]} castShadow>
            <cylinderGeometry args={[3.2, 3.2, 2.2, 20]} />
            <meshStandardMaterial
              color="#b4b3ad"
              metalness={0.65}
              roughness={0.3}
            />
          </mesh>
        </group>
      ))}

      {/* Single Vinyl Record */}
      <group ref={recordGroupRef}>
        <group ref={vinylSpinRef}>
          <mesh position={[0, 0, 3]} rotation={[Math.PI / 2, 0, 0]} castShadow>
            <cylinderGeometry args={[Rd, Rd, 3.2, 128]} />
            <meshStandardMaterial color="#101010" roughness={0.45} />
          </mesh>
          <mesh position={[0, 0, 4.8]}>
            <circleGeometry args={[Rd * 0.995, 128]} />
            <meshStandardMaterial map={grooves} roughness={0.38} />
          </mesh>
          {/* Inner press core with index ticks so rotation is clearly visible */}
          <mesh position={[0, 0, 5.2]}>
            <circleGeometry args={[Rd * 0.3, 64]} />
            <meshStandardMaterial map={coreTex} roughness={0.78} />
          </mesh>
        </group>

        {/* Stationary sheen highlight */}
        <mesh position={[0, 0, 5.05]}>
          <circleGeometry args={[Rd * 0.995, 128]} />
          <meshBasicMaterial
            map={sheen}
            transparent
            opacity={0.18}
            depthWrite={false}
          />
        </mesh>

        {/* Center Label Stamp */}
        <mesh ref={stampRef} castShadow>
          <circleGeometry args={[Rd * 0.3, 96]} />
          <meshStandardMaterial map={img ? cover : label} roughness={0.85} />
        </mesh>

        {/* Error Crack */}
        <mesh ref={crackRef} geometry={crack} position={[0, 0, 6.2]}>
          <meshBasicMaterial color="#e8e7e3" />
        </mesh>
      </group>

      {/* Moving Stamping Gantry Bridge */}
      <group ref={gantryRef}>
        {/* Main dark anodized beam */}
        <mesh castShadow receiveShadow>
          <boxGeometry args={[gantryW, 40, 18]} />
          <meshStandardMaterial
            color="#20201e"
            metalness={0.28}
            roughness={0.5}
          />
        </mesh>
        {/* Silkscreened top faceplate */}
        <mesh position={[0, 0, 9.2]}>
          <planeGeometry args={[gantryW - 2, 38]} />
          <meshStandardMaterial map={gantryFaceTex} roughness={0.6} />
        </mesh>

        {/* Left & right machined linear bearing carriage shoes */}
        {[-railX, railX].map((x) => (
          <group key={x} position={[x, 0, 1]}>
            <mesh castShadow receiveShadow>
              <boxGeometry args={[30, 58, 22]} />
              <meshStandardMaterial
                color="#32322f"
                metalness={0.35}
                roughness={0.48}
              />
            </mesh>
            {/* Silver bearing sleeve cap */}
            <mesh position={[0, 0, 11.5]} castShadow>
              <boxGeometry args={[18, 44, 2.5]} />
              <meshStandardMaterial
                color="#9e9d97"
                metalness={0.65}
                roughness={0.32}
              />
            </mesh>
            <HexBolt position={[0, 15, 13]} radius={2.4} height={1.4} />
            <HexBolt position={[0, -15, 13]} radius={2.4} height={1.4} />
          </group>
        ))}

        {/* Tracking lathe cutting-head carriage that glides inward with progress */}
        <group ref={headCarriageRef} position={[Rd * 0.92, 0, 0]}>
          <mesh position={[0, -24, 1]} castShadow>
            <boxGeometry args={[16, 18, 16]} />
            <meshStandardMaterial
              color="#3a3a36"
              metalness={0.4}
              roughness={0.45}
            />
          </mesh>
          <mesh position={[0, -34, -4]} castShadow>
            <boxGeometry args={[4, 10, 10]} />
            <meshStandardMaterial color="#ff4f1f" roughness={0.4} />
          </mesh>
        </group>

        {/* Progress bar fill inside recessed slot */}
        <mesh ref={progressBarRef} position={[barCenterOffset, 0, 9.6]}>
          <planeGeometry args={[barW, 5]} />
          <meshBasicMaterial color="#ff4f1f" />
        </mesh>
      </group>

      {/* Single Release Sleeve */}
      <group ref={sleeveRef}>
        <mesh castShadow receiveShadow>
          <boxGeometry args={[sleeveW, sleeveW, 5]} />
          {[0, 1, 2, 3].map((f) => (
            <meshStandardMaterial
              key={f}
              attach={`material-${f}`}
              color="#b8b6b0"
            />
          ))}
          <meshStandardMaterial
            attach="material-4"
            map={cover}
            roughness={0.88}
          />
          <meshStandardMaterial attach="material-5" color="#b8b6b0" />
        </mesh>
      </group>
    </>
  );
}

export default function PressScene(props: Props) {
  return (
    <Canvas
      flat
      shadows
      dpr={[1, 2]}
      frameloop={props.visible ? "always" : "demand"}
      style={{ position: "absolute", inset: 0 }}
    >
      <World {...props} />
    </Canvas>
  );
}
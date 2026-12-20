import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { Canvas, useFrame } from "@react-three/fiber";
import * as THREE from "three";
import "./App.css";

const tracks = [
  { title: "Aqua Pacific", artist: "Mellow Fields", duration: "04:18", index: "03", accent: "#69a9a0" },
  { title: "Glass Current", artist: "North Assembly", duration: "05:02", index: "04", accent: "#b86f50" },
  { title: "Soft Voltage", artist: "Serein", duration: "03:46", index: "05", accent: "#7b8fa8" },
];

function VinylRecord({ playing, trackIndex }: { playing: boolean; trackIndex: number }) {
  const record = useRef<THREE.Group>(null);
  useFrame((_, delta) => {
    if (record.current && playing) record.current.rotation.y += delta * 0.42;
  });
  const accent = tracks[trackIndex].accent;

  return (
    <group ref={record}>
      <mesh castShadow>
        <cylinderGeometry args={[2.36, 2.36, 0.105, 96]} />
        <meshStandardMaterial color="#171918" roughness={0.28} metalness={0.18} />
      </mesh>
      {[
        [2.18, 0.006, "#272927"], [1.92, 0.006, "#242624"],
        [1.67, 0.006, "#2b2d2b"], [1.41, 0.006, "#242624"],
        [1.15, 0.006, "#2b2d2b"],
      ].map(([radius, height, color], i) => (
        <mesh key={i} position={[0, 0.061, 0]} rotation={[Math.PI / 2, 0, 0]}>
          <torusGeometry args={[radius as number, height as number, 6, 96]} />
          <meshBasicMaterial color={color as string} />
        </mesh>
      ))}
      <mesh position={[0, 0.067, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <circleGeometry args={[0.82, 64]} />
        <meshStandardMaterial color={accent} roughness={0.62} />
      </mesh>
      <mesh position={[0, 0.071, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <circleGeometry args={[0.105, 32]} />
        <meshStandardMaterial color="#eeeae1" roughness={0.7} />
      </mesh>
    </group>
  );
}

function Dots({ count = 24 }: { count?: number }) {
  return (
    <div className="dot-grid" aria-hidden="true">
      {Array.from({ length: count }).map((_, i) => <i key={i} />)}
    </div>
  );
}

function Waveform() {
  const values = [18,28,13,36,42,24,48,32,58,44,27,38,62,51,33,40,68,46,29,54,37,22,31,17];
  return (
    <div className="waveform" aria-label="Audio waveform">
      {values.map((value, i) => <span key={i} style={{ height: `${value}%` }} />)}
    </div>
  );
}

export default function App() {
  const [playing, setPlaying] = useState(true);
  const [queueOpen, setQueueOpen] = useState(false);
  const [view, setView] = useState<"listening" | "library">("listening");
  const [trackIndex, setTrackIndex] = useState(0);
  const [progress, setProgress] = useState(38);
  const track = tracks[trackIndex];

  useEffect(() => {
    if (!playing) return;
    const timer = window.setInterval(() => setProgress((value) => value >= 100 ? 0 : value + 0.08), 100);
    return () => window.clearInterval(timer);
  }, [playing]);

  const changeTrack = (direction: number) => {
    setTrackIndex((value) => (value + direction + tracks.length) % tracks.length);
    setProgress(0);
  };

  return (
    <main className="app">
      {view === "listening" ? (
        <section className="faceplate" aria-label="Listening faceplate">
          <header className="top-rail">
            <button className="brand" onClick={() => setView("library")} aria-label="Open library">
              <span className="brand-mark"><i /><i /><i /></span><span>VIVARIUM</span>
            </button>
            <div className="top-status"><span>LOCAL SOURCE</span><b>01</b></div>
          </header>

          <aside className="left-readout">
            <div className="section-label"><span>OUTPUT</span><b>01</b></div>
            <div className="meter-block">
              <div className="meter-title"><span>L</span><span>-18</span><span>-12</span><span>-6</span><span>0</span></div>
              <div className="meter">
                {[45,58,72,63,84,70,56,88,76,62,92,68].map((height, i) => <i key={i} style={{ height: `${height}%` }} />)}
              </div>
              <div className="meter-title second"><span>R</span><span>-18</span><span>-12</span><span>-6</span><span>0</span></div>
              <div className="meter">
                {[38,52,65,58,78,69,51,82,74,59,86,64].map((height, i) => <i key={i} style={{ height: `${height}%` }} />)}
              </div>
            </div>
            <div className="technical">
              <span>SAMPLE RATE</span><strong>96.0 <small>kHz</small></strong>
              <span>BIT DEPTH</span><strong>24 <small>bit</small></strong>
            </div>
          </aside>

          <section className="deck-space">
            <div className="deck-heading"><span>SPINDLE / A</span><span>33⅓ RPM</span></div>
            <div className="platter">
              <div className="platter-recess">
                <Canvas orthographic camera={{ position: [0,7,0], zoom: 78, up: [0,0,-1] }} gl={{ alpha: true, antialias: true }} shadows>
                  <ambientLight intensity={1.8} />
                  <directionalLight position={[3,8,4]} intensity={1.8} />
                  <VinylRecord playing={playing} trackIndex={trackIndex} />
                </Canvas>
              </div>
              <div className="platter-index index-top">N</div>
              <div className="platter-index index-right">E</div>
              <div className="platter-index index-bottom">S</div>
              <div className="platter-index index-left">W</div>
            </div>
          </section>

          <aside className="right-readout">
            <div className="track-index"><span>TRACK INDEX</span><b>{track.index}</b></div>
            <div className="track-copy"><span>NOW PLAYING</span><h1>{track.title}</h1><p>{track.artist}</p></div>
            <div className="phase-block">
              <div className="section-label"><span>PHASE</span><b>2CH</b></div>
              <Waveform />
            </div>
            <Dots />
          </aside>

          <footer className="control-deck">
            <button className="queue-toggle" onClick={() => setQueueOpen((open) => !open)} aria-expanded={queueOpen}>
              <span className="queue-icon"><i /><i /><i /></span>QUEUE
            </button>
            <div className="transport">
              <button className="transport-button" onClick={() => changeTrack(-1)} aria-label="Previous track">‹</button>
              <button className="play-button" onClick={() => setPlaying((value) => !value)} aria-label={playing ? "Pause" : "Play"}>
                {playing ? <span className="pause-icon"><i /><i /></span> : <span className="play-icon" />}
              </button>
              <button className="transport-button" onClick={() => changeTrack(1)} aria-label="Next track">›</button>
            </div>
            <div className="time-readout">
              <span>02:38</span>
              <div className="progress" onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setProgress(((event.clientX - rect.left) / rect.width) * 100);
              }}><i style={{ width: `${progress}%` }} /></div>
              <span>{track.duration}</span>
            </div>
          </footer>

          <aside className={`queue-tray ${queueOpen ? "open" : ""}`} aria-label="Queue">
            <div className="queue-header">
              <div><span>STAGING BAY</span><b>UP NEXT</b></div>
              <button onClick={() => setQueueOpen(false)} aria-label="Close queue">×</button>
            </div>
            <div className="queue-list">
              {tracks.map((item, i) => (
                <button className={`queue-item ${i === trackIndex ? "active" : ""}`} key={item.title}
                  onClick={() => { setTrackIndex(i); setProgress(0); }}>
                  <span className="queue-number">{item.index}</span>
                  <span className="mini-record" style={{ "--record-accent": item.accent } as CSSProperties}><i /></span>
                  <span className="queue-copy"><b>{item.title}</b><small>{item.artist}</small></span>
                  <span className="queue-duration">{item.duration}</span>
                </button>
              ))}
            </div>
          </aside>
        </section>
      ) : (
        <section className="library">
          <header className="library-header">
            <button className="brand" onClick={() => setView("listening")} aria-label="Return to listening">
              <span className="brand-mark"><i /><i /><i /></span><span>VIVARIUM</span>
            </button>
            <div className="library-title"><span>COLLECTION</span><strong>Library / 024</strong></div>
            <button className="back-button" onClick={() => setView("listening")}>DECK <span>↗</span></button>
          </header>
          <div className="library-grid">
            {["Aqua Pacific","Glass Current","Soft Voltage","Night Circuit","Field Notes","Low Horizon"].map((title, i) => (
              <button className="sleeve" key={title} onClick={() => { setTrackIndex(i % tracks.length); setView("listening"); }}>
                <div className={`cover cover-${i}`}><span>{String(i + 1).padStart(2,"0")}</span><i /></div>
                <b>{title}</b><small>{["Mellow Fields","North Assembly","Serein"][i % 3]} — 2026</small>
              </button>
            ))}
          </div>
        </section>
      )}
    </main>
  );
}

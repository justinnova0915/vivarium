import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import Scene, { platterRadius } from "./Scene";
import type { Spin } from "./Scene";
import "./App.css";

type Track = { id: string; name: string; album: string; url: string };
type Graph = { ctx: AudioContext; an: AnalyserNode };

const AUDIO = /\.(mp3|flac|m4a|wav|ogg|opus|aac)$/i;
const SECS_PER_REV = 6; // dragging the record one full turn moves 6 seconds
const SET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .-/";
const hueOf = (s: string) => {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
};
const fmt = (s: number) => {
  if (!isFinite(s)) s = 0;
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
};

/* ---------- split-flap (used only for index + title) ---------- */
function Cell({ ch, delay }: { ch: string; delay: number }) {
  const [shown, setShown] = useState(ch);
  const [k, setK] = useState(0);
  useEffect(() => {
    if (shown === ch) return;
    let n = 0, id = 0;
    const t = window.setTimeout(() => {
      id = window.setInterval(() => {
        n++;
        setK((x) => x + 1);
        if (n >= 6) {
          setShown(ch);
          clearInterval(id);
        } else setShown(SET[Math.floor(Math.random() * SET.length)]);
      }, 50);
    }, delay);
    return () => {
      clearTimeout(t);
      clearInterval(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ch]);
  return (
    <span className="cell">
      <b key={k}>{shown}</b>
    </span>
  );
}
function Flap({ text, len, base = 0 }: { text: string; len: number; base?: number }) {
  const t = text.toUpperCase();
  return (
    <div className="flap">
      {Array.from({ length: len }, (_, i) => (
        <Cell key={i} ch={t[i] ?? " "} delay={base + i * 35} />
      ))}
    </div>
  );
}

/* ---------- silkscreened instruments: ring, meters, scope, readouts ---------- */
function Instruments(p: {
  audio: HTMLAudioElement;
  graph: React.MutableRefObject<Graph | null>;
  spin: React.MutableRefObject<Spin>;
  R: number;
  w: number;
  h: number;
}) {
  const { audio, graph, spin, R, w, h } = p;
  const [, tick] = useReducer((x: number) => x + 1, 0);
  const meter = useRef<HTMLCanvasElement>(null);
  const scope = useRef<HTMLCanvasElement>(null);
  const lv = useRef<number[]>(Array(16).fill(0));
  const peak = useRef(-90);

  useEffect(() => {
    let raf = 0;
    const fit = (c: HTMLCanvasElement, cw: number, ch: number) => {
      const d = devicePixelRatio || 1;
      if (c.width !== cw * d) {
        c.width = cw * d;
        c.height = ch * d;
      }
      const g = c.getContext("2d")!;
      g.setTransform(d, 0, 0, d, 0, 0);
      g.clearRect(0, 0, cw, ch);
      return g;
    };
    const loop = () => {
      const an = graph.current?.an;
      const mg = fit(meter.current!, 112, 168);
      const sg = fit(scope.current!, 240, 64);
      const f = new Uint8Array(an ? an.frequencyBinCount : 0);
      const t = new Uint8Array(an ? an.fftSize : 0);
      if (an) {
        an.getByteFrequencyData(f);
        an.getByteTimeDomainData(t);
      }
      for (let b = 0; b < 16; b++) {
        let v = 0;
        if (an) {
          const lo = Math.floor(2 * Math.pow(350, b / 16));
          const hi = Math.max(lo + 1, Math.floor(2 * Math.pow(350, (b + 1) / 16)));
          let s = 0;
          for (let i = lo; i < hi; i++) s += f[i];
          v = s / (hi - lo) / 255;
        }
        lv.current[b] = Math.max(v, lv.current[b] - 0.025);
        const lit = Math.round(Math.pow(lv.current[b], 1.4) * 24);
        for (let s = 0; s < 24; s++) {
          mg.fillStyle = s < lit ? (s >= 21 ? "#ff4f1f" : "#171716") : "rgba(23,23,22,.12)";
          mg.fillRect(b * 7, 168 - (s + 1) * 7 + 1, 5, 5);
        }
      }
      sg.strokeStyle = "rgba(23,23,22,.25)";
      sg.beginPath();
      sg.moveTo(0, 32);
      sg.lineTo(240, 32);
      sg.stroke();
      sg.strokeStyle = "#171716";
      sg.beginPath();
      let pk = 0;
      for (let x = 0; x < 240; x++) {
        const v = an ? (t[Math.floor((x / 240) * t.length)] - 128) / 128 : 0;
        pk = Math.max(pk, Math.abs(v));
        sg.lineTo(x, 32 - v * 30);
      }
      sg.stroke();
      peak.current = Math.max(pk > 0.0001 ? 20 * Math.log10(pk) : -90, peak.current - 0.6);
      tick();
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [graph]);

  const dur = audio.duration || 0;
  const el = audio.currentTime || 0;
  const frac = dur ? el / dur : 0;
  const cx = w / 2, cy = h / 2, r0 = R + 22;
  const seek = (e: React.PointerEvent) => {
    if (!dur) return;
    const a = Math.atan2(e.clientY - cy, e.clientX - cx) + Math.PI / 2;
    audio.currentTime = ((((a / (2 * Math.PI)) % 1) + 1) % 1) * dur;
  };
  const sr = graph.current?.ctx.sampleRate;

  return (
    <>
      <svg className="ring" width={w} height={h}>
        {Array.from({ length: 120 }, (_, i) => {
          const major = i % 10 === 0;
          const on = i / 120 < frac;
          return (
            <line
              key={i}
              x1={cx} y1={cy - r0} x2={cx} y2={cy - r0 - (major ? 14 : 7)}
              transform={`rotate(${(i / 120) * 360} ${cx} ${cy})`}
              stroke={on ? "#ff4f1f" : "#171716"}
              strokeOpacity={on ? 1 : major ? 0.7 : 0.35}
              strokeWidth={major ? 2 : 1.5}
            />
          );
        })}
        <circle
          className="seek" cx={cx} cy={cy} r={r0 + 8} fill="none" stroke="transparent" strokeWidth={34}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            seek(e);
          }}
          onPointerMove={(e) => e.buttons && seek(e)}
        />
      </svg>
      <dl className="read">
        <dt>Speed</dt><dd>{((spin.current.speed * 30) / Math.PI).toFixed(1)} rpm</dd>
        <dt>Rate</dt><dd>{sr ? (sr / 1000).toFixed(1) + " kHz" : "-"}</dd>
        <dt>Elapsed</dt><dd>{fmt(el)}</dd>
        <dt>Remaining</dt><dd>{fmt(Math.max(0, dur - el))}</dd>
        <dt>Peak</dt><dd>{peak.current > -89 ? peak.current.toFixed(1) : "-inf"} dB</dd>
      </dl>
      <div className="meters"><canvas ref={meter} style={{ width: 112, height: 168 }} /><span>Spectrum, 16 bands</span></div>
      <div className="scope"><canvas ref={scope} style={{ width: 240, height: 64 }} /><span>Waveform</span></div>
    </>
  );
}

/* ---------- app ---------- */
export default function App() {
  const [lib, setLib] = useState<Track[]>([]);
  const [queue, setQueue] = useState<Track[]>([]);
  const [idx, setIdx] = useState(0);
  const [nonce, setNonce] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [view, setView] = useState<"listen" | "library">("listen");
  const [tray, setTray] = useState(false);
  const [q, setQ] = useState("");
  const [win, setWin] = useState({ w: innerWidth, h: innerHeight });

  const audio = useMemo(() => new Audio(), []);
  const graph = useRef<Graph | null>(null);
  const spin = useRef<Spin>({ angle: 0, speed: 0, scrubbing: false });
  const wantPlay = useRef(false);
  const seated = useRef(() => {});
  const fileIn = useRef<HTMLInputElement>(null);
  const dragFrom = useRef<number | null>(null);
  const rec = useRef<{ a: number; moved: number; was: boolean } | null>(null);
  const keys = useRef((_: KeyboardEvent) => {});

  const cur = queue[idx];
  const R = platterRadius(win.w, win.h);

  useEffect(() => {
    const f = () => setWin({ w: innerWidth, h: innerHeight });
    addEventListener("resize", f);
    return () => removeEventListener("resize", f);
  }, []);

  const ensureGraph = () => {
    if (graph.current) {
      if (graph.current.ctx.state === "suspended") graph.current.ctx.resume();
      return;
    }
    const ctx = new AudioContext();
    const src = ctx.createMediaElementSource(audio);
    const an = ctx.createAnalyser();
    an.fftSize = 2048;
    an.smoothingTimeConstant = 0.7;
    src.connect(an);
    an.connect(ctx.destination);
    graph.current = { ctx, an };
  };
  const play = () => {
    ensureGraph();
    wantPlay.current = true;
    if (audio.src) audio.play().catch(() => {});
    setPlaying(true);
  };
  const pause = () => {
    wantPlay.current = false;
    audio.pause();
    setPlaying(false);
  };
  const toggle = () => cur && (playing ? pause() : play());
  const next = () => {
    if (idx < queue.length - 1) setIdx(idx + 1);
    else {
      pause();
      audio.currentTime = 0;
    }
  };
  const prev = () => (audio.currentTime > 3 || idx === 0 ? (audio.currentTime = 0) : setIdx(idx - 1));

  seated.current = () => {
    if (!cur) return;
    audio.src = cur.url;
    if (wantPlay.current) audio.play().catch(() => {});
  };
  useEffect(() => {
    audio.pause(); // old disc comes off silent
  }, [cur?.id, nonce, audio]);
  useEffect(() => {
    audio.onended = () => next();
  });

  const startAlbum = (tracks: Track[]) => {
    ensureGraph();
    wantPlay.current = true;
    audio.pause();
    setQueue(tracks);
    setIdx(0);
    setNonce((n) => n + 1);
    setPlaying(true);
    setView("listen");
  };
  const load = (e: React.ChangeEvent<HTMLInputElement>) => {
    const rel = (f: File) => (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
    const files = Array.from(e.target.files ?? []).filter((f) => AUDIO.test(f.name));
    files.sort((a, b) => rel(a).localeCompare(rel(b), undefined, { numeric: true }));
    const tracks: Track[] = files.map((f, i) => {
      const parts = rel(f).split("/");
      return {
        id: `${i}-${f.name}-${f.size}`,
        name: f.name.replace(AUDIO, ""),
        album: parts.length > 1 ? parts[parts.length - 2] : "Loose tracks",
        url: URL.createObjectURL(f),
      };
    });
    e.target.value = "";
    if (!tracks.length) return;
    setLib(tracks);
    startAlbum(tracks);
  };

  const reorder = (from: number, to: number) => {
    if (from === to) return;
    const id = cur?.id;
    const a = [...queue];
    const [m] = a.splice(from, 1);
    a.splice(to, 0, m);
    setQueue(a);
    setIdx(Math.max(0, a.findIndex((t) => t.id === id)));
  };
  const removeAt = (i: number) => {
    setQueue(queue.filter((_, k) => k !== i));
    if (i < idx) setIdx(idx - 1);
  };
  const jump = (i: number) => {
    ensureGraph();
    wantPlay.current = true;
    setPlaying(true);
    if (i === idx) audio.play().catch(() => {});
    else setIdx(i);
  };
  const addAlbum = (tracks: Track[]) =>
    setQueue((qs) => [...qs, ...tracks.filter((t) => !qs.some((x) => x.id === t.id))]);

  keys.current = (e) => {
    if ((e.target as HTMLElement).tagName === "INPUT") return;
    if (e.code === "Space") { e.preventDefault(); toggle(); }
    else if (e.code === "ArrowRight") e.shiftKey ? next() : (audio.currentTime += 5);
    else if (e.code === "ArrowLeft") e.shiftKey ? prev() : (audio.currentTime -= 5);
    else if (e.key === "q") setTray((t) => !t);
    else if (e.key === "l") setView((v) => (v === "listen" ? "library" : "listen"));
  };
  useEffect(() => {
    const f = (e: KeyboardEvent) => keys.current(e);
    addEventListener("keydown", f);
    return () => removeEventListener("keydown", f);
  }, []);

  /* drag the record to scrub; click it to play/pause */
  const ang = (e: React.PointerEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    return Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2));
  };
  const recDown = (e: React.PointerEvent) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    rec.current = { a: ang(e), moved: 0, was: !audio.paused };
  };
  const recMove = (e: React.PointerEvent) => {
    const r = rec.current;
    if (!r || !cur) return;
    const a = ang(e);
    let d = a - r.a;
    if (d > Math.PI) d -= 2 * Math.PI;
    if (d < -Math.PI) d += 2 * Math.PI;
    r.a = a;
    r.moved += Math.abs(d);
    if (r.moved > 0.12) {
      if (!spin.current.scrubbing) {
        spin.current.scrubbing = true;
        audio.pause();
      }
      spin.current.angle += d;
      const dur = audio.duration || 0;
      audio.currentTime = Math.min(dur, Math.max(0, audio.currentTime + (d / (2 * Math.PI)) * SECS_PER_REV));
    }
  };
  const recUp = () => {
    const r = rec.current;
    rec.current = null;
    if (!r) return;
    if (r.moved <= 0.12) toggle();
    else {
      spin.current.scrubbing = false;
      if (r.was) audio.play().catch(() => {});
    }
  };

  const albums = useMemo(() => {
    const m = new Map<string, Track[]>();
    lib.forEach((t) => {
      const a = m.get(t.album) || [];
      a.push(t);
      m.set(t.album, a);
    });
    const s = q.trim().toLowerCase();
    return [...m]
      .map(([name, tracks]) => ({ name, tracks }))
      .filter((a) => !s || a.name.toLowerCase().includes(s) || a.tracks.some((t) => t.name.toLowerCase().includes(s)));
  }, [lib, q]);

  return (
    <div className="app" style={{ ["--R" as string]: R + "px" }}>
      <input ref={fileIn} type="file" multiple hidden onChange={load} {...({ webkitdirectory: "" } as object)} />

      <div className={"pane listen" + (view === "library" ? " away" : "")}>
        <Scene
          active={view === "listen"}
          spin={spin}
          playing={playing}
          hue={cur ? hueOf(cur.album) : null}
          trackKey={cur ? cur.id + ":" + nonce : null}
          onSeated={() => seated.current()}
        />
        <div className="lines" />
        <div className="frame" />

        <div className="title">
          <Flap text={cur ? `${String(idx + 1).padStart(2, "0")}/${String(queue.length).padStart(2, "0")}` : "--/--"} len={5} />
          <Flap text={cur ? cur.name : "no disc"} len={20} base={120} />
          <p className="album">{cur ? cur.album : "Load a folder to begin"}</p>
        </div>

        <nav className="nav">
          <button className="btn" onClick={() => fileIn.current?.click()}>Load folder</button>
          <button className="btn" onClick={() => setTray((t) => !t)}>Queue</button>
          <button className="btn" onClick={() => setView("library")}>Library</button>
        </nav>

        <Instruments audio={audio} graph={graph} spin={spin} R={R} w={win.w} h={win.h} />

        <div
          className="scrub"
          style={{ width: R * 1.88, height: R * 1.88, cursor: cur ? "grab" : "default" }}
          onPointerDown={recDown}
          onPointerMove={recMove}
          onPointerUp={recUp}
        />
        {!cur && <button className="btn go load" onClick={() => fileIn.current?.click()}>Load folder</button>}

        <div className="transport">
          <button className="btn" onClick={prev}>Prev</button>
          <button className="btn go" onClick={toggle}>{playing ? "Pause" : "Play"}</button>
          <button className="btn" onClick={next}>Next</button>
        </div>

        <aside className={"tray" + (tray ? " open" : "")}>
          <h2>Queue</h2>
          <ol>
            {queue.map((t, i) => (
              <li
                key={t.id}
                className={i === idx ? "on" : ""}
                draggable
                onDragStart={() => (dragFrom.current = i)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={() => dragFrom.current !== null && reorder(dragFrom.current, i)}
              >
                <button className="row" onClick={() => jump(i)}>
                  <span className="n">{String(i + 1).padStart(2, "0")}</span>
                  <span className="t">{t.name}</span>
                </button>
                {i !== idx && <button className="x" onClick={() => removeAt(i)}>Remove</button>}
              </li>
            ))}
          </ol>
          {!queue.length && <p className="empty">Nothing queued.</p>}
        </aside>
      </div>

      <div className={"pane library" + (view === "library" ? " in" : "")}>
        <header className="libhead">
          <button className="btn" onClick={() => setView("listen")}>Back to deck</button>
          <input className="search" placeholder="Search albums and tracks" value={q} onChange={(e) => setQ(e.target.value)} />
          <span>{albums.length} albums</span>
        </header>
        <div className="rack" onWheel={(e) => (e.currentTarget.scrollLeft += e.deltaY + e.deltaX)}>
          {albums.map((a) => (
            <div className="sleeve" key={a.name}>
              <button className="cover" style={{ background: `hsl(${hueOf(a.name)} 22% 66%)` }} onClick={() => startAlbum(a.tracks)}>
                <span>{a.name.slice(0, 1)}</span>
              </button>
              <div className="cap">
                <b>{a.name}</b>
                <i>{a.tracks.length} tracks</i>
                <button className="link" onClick={() => addAlbum(a.tracks)}>Add to queue</button>
              </div>
            </div>
          ))}
        </div>
        <div className="ledge" />
        {!albums.length && <p className="empty mid">{lib.length ? "No matches." : "Your library is empty. Load a folder from the deck."}</p>}
      </div>
    </div>
  );
}

import { useState } from "react";
import "./queue.css";

export type QueueTrack = {
  id: string;
  key: string;
  title: string;
  artist: string;
  duration: number;
};

type RepeatMode = "off" | "all" | "one";

type Props = {
  open: boolean;
  queue: QueueTrack[];
  idx: number;
  arts: Record<string, string>;
  repeat: RepeatMode;
  liveFrac: number;
  info: (t: QueueTrack) => { title: string; artist: string };
  fmt: (s: number) => string;
  onJump: (i: number) => void;
  onRemove: (i: number) => void;
  onReorder: (from: number, to: number) => void;
  onShuffle: () => void;
  onCycleRepeat: () => void;
  onClear: () => void;
};

const PEEK_STEP = 56; // shows the top spine + sliver of cover art per sleeve
const PUSH_DOWN = 196; // how far front sleeves slide down to reveal the hovered jacket

export default function QueueBin(p: Props) {
  const { open, queue, idx, arts, repeat, liveFrac, info, fmt } = p;
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [overIdx, setOverIdx] = useState<number | null>(null);

  const totalSecs = queue.reduce((sum, t) => sum + (t.duration || 0), 0);
  const baseHeight = queue.length ? (queue.length - 1) * PEEK_STEP + 260 : 0;
  const crateHeight = hoverIdx !== null ? baseHeight + PUSH_DOWN : baseHeight;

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

      <div className="bin-well" onMouseLeave={() => setHoverIdx(null)}>
        {queue.length > 0 ? (
          <div className="bin-stack" style={{ height: crateHeight }}>
            {queue.map((t, i) => {
              const ti = info(t);
              const img = arts[t.key];
              const isNow = i === idx;
              const isHovered = hoverIdx === i;

              let y = i * PEEK_STEP;
              let scale = 1 - Math.min(0.06, (queue.length - 1 - i) * 0.015);
              let rotX = -6;

              if (hoverIdx !== null) {
                if (i < hoverIdx) {
                  y -= 10;
                  rotX = -14;
                } else if (i === hoverIdx) {
                  y -= 6;
                  rotX = 0;
                  scale = 1.02;
                } else {
                  y += PUSH_DOWN;
                  rotX = -4;
                }
              }

              return (
                <div
                  key={t.id}
                  draggable
                  onMouseEnter={() => setHoverIdx(i)}
                  onDragStart={() => setDragIdx(i)}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setOverIdx(i);
                  }}
                  onDragLeave={() => setOverIdx((o) => (o === i ? null : o))}
                  onDrop={() => {
                    if (dragIdx !== null) p.onReorder(dragIdx, i);
                    setDragIdx(null);
                    setOverIdx(null);
                  }}
                  onDragEnd={() => {
                    setDragIdx(null);
                    setOverIdx(null);
                  }}
                  onClick={() => p.onJump(i)}
                  className={
                    "crate-sleeve" +
                    (isNow ? " on" : "") +
                    (isHovered ? " hovered" : "") +
                    (dragIdx === i ? " dragging" : "") +
                    (overIdx === i && dragIdx !== i ? " drop-over" : "")
                  }
                  style={{
                    zIndex: isHovered ? 200 : i + 1,
                    transform: `translateY(${y}px) perspective(600px) rotateX(${rotX}deg) scale(${scale})`,
                  }}
                >
                  <div className="vinyl-peek" />

                  <div className="spine-edge">
                    <span className="edge-idx" title="Drag to reorder">
                      {String(i + 1).padStart(2, "0")}
                    </span>
                    <span className="edge-title">{ti.title}</span>
                    <span className="edge-dur">{t.duration ? fmt(t.duration) : "--:--"}</span>
                    {!isNow && (
                      <button
                        className="edge-rm"
                        aria-label="Remove"
                        onClick={(e) => {
                          e.stopPropagation();
                          p.onRemove(i);
                          if (hoverIdx === i) setHoverIdx(null);
                        }}
                      >
                        ×
                      </button>
                    )}
                    {isNow && (
                      <div className="prog-line">
                        <i style={{ width: `${liveFrac * 100}%` }} />
                      </div>
                    )}
                  </div>

                  <div className="jacket-body">
                    {img ? (
                      <img src={img} alt="" />
                    ) : (
                      <div className="jacket-blank">{ti.title.slice(0, 2).toUpperCase()}</div>
                    )}
                    <div className="jacket-meta">
                      <b>{ti.title}</b>
                      <span>{ti.artist || "Unknown artist"}</span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="empty">Nothing queued.</p>
        )}
      </div>
    </aside>
  );
}
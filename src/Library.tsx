import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import QueueBin from "./queue";
import type { DropTarget, PendingDrop, QueueSleeve, QueueTrack } from "./queue";
import "./Library.css";

export type LibraryTrack = {
  id: string;
  key: string;
  path: string;
  mime: string;
  folder: string;
  title: string;
  artist: string;
  feat: string;
  album: string;
  art: string | null;
  duration: number;
};

export type AlbumGroup = { name: string; tracks: LibraryTrack[] };
export type RepeatMode = "off" | "all" | "one";

type FlyCard = {
  key: string;
  itemId: string;
  art: string | null;
  title: string;
  startX: number;
  startY: number;
  startW: number;
  startH: number;
  targetX: number;
  targetY: number;
  targetSize: number;
  delayMs: number;
  tiltDeg: number;
};

type LaunchOrigin = {
  rect: DOMRect;
  art: string | null;
  title: string;
  ids: string[];
};

type CoverRefMap = Map<string, HTMLButtonElement>;
type LaunchOriginMap = Map<number, LaunchOrigin>;

type Props = {
  active: boolean;
  libCount: number;
  albums: AlbumGroup[];
  queueItems: QueueSleeve[];
  idx: number;
  playing: boolean;
  repeat: RepeatMode;
  liveFrac: number;
  arts: Record<string, string>;
  query: string;
  activeAlbumName: string | null;
  fmt: (s: number) => string;
  onQueryChange: (q: string) => void;
  onBack: () => void;
  onLoadFolder: () => void;
  onStartAlbum: (a: AlbumGroup) => void;
  onPlayAlbumNext: (a: AlbumGroup) => string[];
  onAddAlbum: (a: AlbumGroup) => string[];
  onQueueSingle: (track: QueueTrack, artKey: string) => void;
  onJump: (i: number, trackIdx?: number) => void;
  onRemove: (i: number) => void;
  onReorder: (from: number, to: number) => void;
  onShuffle: () => void;
  onCycleRepeat: () => void;
  onClear: () => void;
};

const LIFT_MS = 110;
const ARC_MS = 430;

const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
const easeInOutCubic = (t: number) =>
  t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

const prefersReducedMotion = () =>
  typeof window !== "undefined" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function FlySleeve({
  card,
  onLand,
}: {
  card: FlyCard;
  onLand: (key: string, itemId: string) => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const shadowRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef(card);
  const onLandRef = useRef(onLand);
  cardRef.current = card;
  onLandRef.current = onLand;

  useEffect(() => {
    const start = performance.now();
    let raf = 0;
    let landed = false;

    const tick = (now: number) => {
      const c = cardRef.current;
      const wrap = wrapRef.current;
      const sh = shadowRef.current;
      if (!wrap || !sh) {
        raf = requestAnimationFrame(tick);
        return;
      }

      const elapsed = now - start - c.delayMs;
      if (elapsed < 0) {
        wrap.style.opacity = "0";
        sh.style.opacity = "0";
        raf = requestAnimationFrame(tick);
        return;
      }

      const targetScale = c.targetSize / Math.max(1, c.startH);
      let cx = c.startX;
      let cy = c.startY;
      let sc = 1;
      let rotZ = 0;
      let lift = 0;

      if (elapsed < LIFT_MS) {
        const p = Math.min(1, elapsed / LIFT_MS);
        const e = easeOutCubic(p);
        cy = c.startY - 24 * e;
        sc = 1 + 0.05 * e;
        rotZ = c.tiltDeg * e;
        lift = e * 0.65;
      } else if (elapsed < LIFT_MS + ARC_MS) {
        const p = Math.min(1, (elapsed - LIFT_MS) / ARC_MS);
        const e = easeInOutCubic(p);

        const p0x = c.startX;
        const p0y = c.startY - 24;
        const p2x = c.targetX;
        const p2y = c.targetY;
        const cpx = (p0x + p2x) * 0.5 + (p2x >= p0x ? 22 : -22);
        const cpy = Math.min(p0y, p2y) - 54;

        const omt = 1 - e;
        cx = omt * omt * p0x + 2 * omt * e * cpx + e * e * p2x;
        cy = omt * omt * p0y + 2 * omt * e * cpy + e * e * p2y;
        sc = 1.05 + (targetScale - 1.05) * e;
        rotZ = c.tiltDeg * (1 - easeOutCubic(Math.min(1, p / 0.72)));
        lift = Math.sin(p * Math.PI);
      } else {
        if (!landed) {
          landed = true;
          onLandRef.current(c.key, c.itemId);
        }
        return;
      }

      const halfW = c.startW / 2;
      const halfH = c.startH / 2;
      const visScale = sc * (1 + 0.04 * lift);

      wrap.style.opacity = "1";
      wrap.style.transform = `translate3d(${cx - halfW}px, ${cy - halfH}px, 0) scale(${visScale}) rotateZ(${rotZ}deg)`;

      const shOffX = 4 + 18 * lift;
      const shOffY = 6 + 22 * lift;
      sh.style.opacity = String(0.14 + 0.24 * lift);
      sh.style.transform = `translate3d(${cx - halfW + shOffX}px, ${cy - halfH + shOffY}px, 0) scale(${visScale * 0.98}) rotateZ(${rotZ}deg)`;

      raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [card.key]);

  return createPortal(
    <div className="lib-fly-layer">
      <div ref={shadowRef} className="lib-fly-shadow" style={{ width: card.startW, height: card.startH, opacity: 0 }} />
      <div ref={wrapRef} className={"lib-fly-card" + (card.art ? "" : " blank")} style={{ width: card.startW, height: card.startH, opacity: 0 }}>
        {card.art ? <img src={card.art} alt="" /> : <span>{card.title}</span>}
      </div>
    </div>,
    document.body
  );
}

export default function Library(p: Props) {
  const { active, libCount, albums, queueItems, idx, playing, repeat, liveFrac, arts, query, activeAlbumName, fmt } = p;

  const [flyCards, setFlyCards] = useState<FlyCard[]>([]);
  const [hiddenIds, setHiddenIds] = useState<string[]>([]);
  const [pendingDrop, setPendingDrop] = useState<PendingDrop | null>(null);
  const [entered, setEntered] = useState(false);

  const rackRef = useRef<HTMLDivElement>(null);
  const rulerRef = useRef<HTMLDivElement>(null);
  const rackThumbRef = useRef<HTMLDivElement>(null);
  const coverRefs = useRef<CoverRefMap>(new Map());
  const originsRef = useRef<LaunchOriginMap>(new Map());
  const dropSeqRef = useRef(0);
  const flySeqRef = useRef(0);

  const syncRackThumb = () => {
    const rack = rackRef.current;
    const ruler = rulerRef.current;
    const thumb = rackThumbRef.current;
    if (!rack || !ruler || !thumb) return;
    const max = rack.scrollWidth - rack.clientWidth;
    if (max <= 2) {
      thumb.style.opacity = "0";
      return;
    }
    const frac = Math.max(0.08, Math.min(1, rack.clientWidth / rack.scrollWidth));
    const ratio = Math.max(0, Math.min(1, rack.scrollLeft / max));
    const rulerW = ruler.clientWidth;
    const thumbW = frac * rulerW;
    thumb.style.opacity = "1";
    thumb.style.width = `${thumbW}px`;
    thumb.style.transform = `translate3d(${ratio * (rulerW - thumbW)}px, 0, 0)`;
  };

  useEffect(() => {
    if (!active) {
      setEntered(false);
      setFlyCards([]);
      setHiddenIds([]);
      setPendingDrop(null);
      originsRef.current.clear();
      return;
    }
    const raf = requestAnimationFrame(() => {
      setEntered(true);
      syncRackThumb();
    });
    const onResize = () => syncRackThumb();
    window.addEventListener("resize", onResize);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", onResize);
    };
  }, [active, albums.length]);

  const revealItem = useCallback((itemId: string) => {
    setHiddenIds((prev) => (prev.includes(itemId) ? prev.filter((id) => id !== itemId) : prev));
  }, []);

  const handleDropTargets = useCallback((seq: number, targets: DropTarget[]) => {
    const origin = originsRef.current.get(seq);
    originsRef.current.delete(seq);
    setPendingDrop((curPending) => (curPending?.seq === seq ? null : curPending));
    if (!origin) return;

    if (!targets.length || prefersReducedMotion()) {
      setHiddenIds((prev) => prev.filter((id) => !origin.ids.includes(id)));
      return;
    }

    const startX = origin.rect.left + origin.rect.width / 2;
    const startY = origin.rect.top + origin.rect.height / 2;

    const newCards: FlyCard[] = targets.map((tg, k) => ({
      key: `${++flySeqRef.current}:${tg.trackId}`,
      itemId: tg.trackId,
      art: origin.art,
      title: origin.title,
      startX,
      startY,
      startW: origin.rect.width,
      startH: origin.rect.height,
      targetX: tg.x,
      targetY: tg.y,
      targetSize: tg.size,
      delayMs: k * 55,
      tiltDeg: (k % 2 === 0 ? -1 : 1) * 3.5,
    }));

    setFlyCards((prev) => [...prev, ...newCards]);
  }, []);

  const launchAlbumAction = (a: AlbumGroup, mode: "end" | "next") => {
    const coverEl = coverRefs.current.get(a.name);
    const rect = coverEl?.getBoundingClientRect() ?? null;
    const ids = mode === "next" ? p.onPlayAlbumNext(a) : p.onAddAlbum(a);
    if (!ids.length || !rect || prefersReducedMotion() || !active) return;

    const seq = ++dropSeqRef.current;
    originsRef.current.set(seq, {
      rect,
      art: arts[a.tracks[0]?.key] ?? null,
      title: a.name,
      ids,
    });
    setHiddenIds((prev) => [...new Set([...prev, ...ids])]);
    setPendingDrop({ seq, ids });
  };

  const handleFlyLand = useCallback((key: string, itemId: string) => {
    setFlyCards((prev) => prev.filter((c) => c.key !== key));
    revealItem(itemId);
  }, [revealItem]);

  const totalLibTracks = useMemo(
    () => albums.reduce((sum, a) => sum + a.tracks.length, 0),
    [albums]
  );

  return (
    <div className={"pane library" + (active ? " in" : "") + (entered ? " entered" : "")}>
      <div className="lib-frame" />

      <header className="libhead">
        <button className="btn" onClick={p.onBack}>Back to deck</button>
        <div className="search-wrap">
          <input
            className="search"
            placeholder="Search albums, artists and tracks"
            value={query}
            onChange={(e) => p.onQueryChange(e.target.value)}
          />
          {query && (
            <button className="search-clr" aria-label="Clear search" onClick={() => p.onQueryChange("")}>×</button>
          )}
        </div>
        <div className="lib-meta">
          <span>{albums.length} album{albums.length === 1 ? "" : "s"} · {totalLibTracks} track{totalLibTracks === 1 ? "" : "s"}</span>
          <small>Vivarium / LIB-01</small>
        </div>
      </header>

      <section className="lib-rack-area">
        <div
          ref={rackRef}
          className="rack"
          onScroll={syncRackThumb}
          onWheel={(e) => {
            if (Math.abs(e.deltaY) >= Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY;
            else e.currentTarget.scrollLeft += e.deltaX;
          }}
        >
          {albums.map((a, i) => {
            const img = arts[a.tracks[0]?.key];
            const albumDur = a.tracks.reduce((sum, t) => sum + (t.duration || 0), 0);
            const isPlayingAlbum = activeAlbumName === a.name;

            return (
              <div
                className={"sleeve" + (isPlayingAlbum ? " active-album" : "")}
                key={a.name}
                style={{ ["--i" as string]: Math.min(i, 8) }}
              >
                <div className="sleeve-body">
                  <div className="sleeve-media">
                    <div className="sleeve-vinyl" aria-hidden="true">
                      <i className="vinyl-label" />
                    </div>
                    <button
                      ref={(el) => {
                        if (el) coverRefs.current.set(a.name, el);
                        else coverRefs.current.delete(a.name);
                      }}
                      className={"cover" + (img ? "" : " blank")}
                      onClick={() => p.onStartAlbum(a)}
                      title={`Play ${a.name}`}
                    >
                      {img ? <img src={img} alt="" /> : <span>{a.name}</span>}
                    </button>
                  </div>

                  <div className="cap">
                    <div className="cap-head">
                      <span className="cap-idx">{String(i + 1).padStart(2, "0")}</span>
                      <b>{a.name}</b>
                    </div>
                    <i>
                      {a.tracks.length} track{a.tracks.length === 1 ? "" : "s"}
                      {albumDur ? ` · ${fmt(albumDur)}` : ""}
                      {isPlayingAlbum && <em className="now-tag">{playing ? "ON DECK" : "CUE"}</em>}
                    </i>
                    <div className="cap-acts">
                      <button className="qbtn" onClick={() => launchAlbumAction(a, "next")}>Play next</button>
                      <button className="qbtn qbtn-queue" onClick={() => launchAlbumAction(a, "end")}>+ Queue</button>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {!albums.length && (
          <div className="lib-empty">
            <p className="empty">
              {libCount ? "No matching albums or tracks." : "Your library is empty. Load a folder to populate the rack."}
            </p>
            {!libCount && <button className="btn go" onClick={p.onLoadFolder}>Load folder</button>}
          </div>
        )}
      </section>

      <div className="ledge">
        <div ref={rulerRef} className="ledge-ruler">
          <div ref={rackThumbRef} className="ledge-thumb" />
        </div>
      </div>

      <section className="lib-queue">
        <QueueBin
          open={active}
          orientation="horizontal"
          variant="embedded"
          title="Queue Rail"
          items={queueItems}
          idx={idx}
          arts={arts}
          repeat={repeat}
          liveFrac={liveFrac}
          hiddenSleeveIds={hiddenIds}
          pendingDrop={pendingDrop}
          onDropTargets={handleDropTargets}
          fmt={fmt}
          onJump={p.onJump}
          onQueueSingle={p.onQueueSingle}
          onRemove={p.onRemove}
          onReorder={p.onReorder}
          onShuffle={p.onShuffle}
          onCycleRepeat={p.onCycleRepeat}
          onClear={p.onClear}
        />
      </section>

      {flyCards.map((card) => (
        <FlySleeve key={card.key} card={card} onLand={handleFlyLand} />
      ))}
    </div>
  );
}
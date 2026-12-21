import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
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
  trackId: string;
  art: string | null;
  title: string;
  startX: number;
  startY: number;
  startW: number;
  startH: number;
  targetX: number;
  targetY: number;
  targetW: number;
  delayMs: number;
  tiltDeg: number;
};

type PendingLaunch = {
  ids: string[];
  rect: DOMRect;
  art: string | null;
  title: string;
  mode: "end" | "next";
};

type SlotRefMap = Map<string, HTMLDivElement>;
type LeftMap = Map<string, number>;

type Props = {
  active: boolean;
  libCount: number;
  albums: AlbumGroup[];
  queue: LibraryTrack[];
  idx: number;
  playing: boolean;
  repeat: RepeatMode;
  liveFrac: number;
  arts: Record<string, string>;
  query: string;
  info: (t: LibraryTrack) => { title: string; artist: string; feat: string };
  fmt: (s: number) => string;
  onQueryChange: (q: string) => void;
  onBack: () => void;
  onLoadFolder: () => void;
  onStartAlbum: (tracks: LibraryTrack[]) => void;
  onPlayAlbumNext: (tracks: LibraryTrack[]) => string[];
  onAddAlbum: (tracks: LibraryTrack[]) => string[];
  onJump: (i: number) => void;
  onRemove: (i: number) => void;
  onReorder: (from: number, to: number) => void;
  onShuffle: () => void;
  onCycleRepeat: () => void;
  onClear: () => void;
};

const MAX_FLY = 4;
const STAGGER_MS = 55;
const LIFT_MS = 120;
const ARC_MS = 420;
const TOTAL_FLY_MS = LIFT_MS + ARC_MS;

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
  onLand: (key: string, trackId: string) => void;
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

      const targetScale = c.targetW / Math.max(1, c.startW);
      let cx = c.startX;
      let cy = c.startY;
      let sc = 1;
      let rot = 0;
      let lift = 0;

      if (elapsed < LIFT_MS) {
        const p = Math.min(1, elapsed / LIFT_MS);
        const e = easeOutCubic(p);
        cy = c.startY - 24 * e;
        sc = 1 + 0.05 * e;
        rot = c.tiltDeg * e;
        lift = e * 0.65;
      } else if (elapsed < TOTAL_FLY_MS) {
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
        rot = c.tiltDeg * (1 - easeOutCubic(Math.min(1, p / 0.72)));
        lift = Math.sin(p * Math.PI);
      } else {
        cx = c.targetX;
        cy = c.targetY;
        sc = targetScale;
        rot = 0;
        lift = 0;
        if (!landed) {
          landed = true;
          onLandRef.current(c.key, c.trackId);
          return;
        }
      }

      const halfW = c.startW / 2;
      const halfH = c.startH / 2;
      const visScale = sc * (1 + 0.05 * lift);

      wrap.style.opacity = "1";
      wrap.style.transform = `translate3d(${cx - halfW}px, ${cy - halfH}px, 0) scale(${visScale}) rotate(${rot}deg)`;

      const shOffX = 4 + 18 * lift;
      const shOffY = 6 + 22 * lift;
      sh.style.opacity = String(0.16 + 0.28 * lift);
      sh.style.transform = `translate3d(${cx - halfW + shOffX}px, ${cy - halfH + shOffY}px, 0) scale(${visScale * 0.98}) rotate(${rot}deg)`;

      raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [card.key]);

  return createPortal(
    <div className="lib-fly-layer">
      <div
        ref={shadowRef}
        className="lib-fly-shadow"
        style={{ width: card.startW, height: card.startH, opacity: 0 }}
      />
      <div
        ref={wrapRef}
        className={"lib-fly-card" + (card.art ? "" : " blank")}
        style={{ width: card.startW, height: card.startH, opacity: 0 }}
      >
        {card.art ? (
          <img src={card.art} alt="" />
        ) : (
          <span>{card.title}</span>
        )}
      </div>
    </div>,
    document.body
  );
}

export default function Library(p: Props) {
  const { active, libCount, albums, queue, idx, playing, repeat, liveFrac, arts, query, info, fmt } = p;

  const [flyCards, setFlyCards] = useState<FlyCard[]>([]);
  const [hiddenIds, setHiddenIds] = useState<Set<string>>(() => new Set());
  const [settledIds, setSettledIds] = useState<Set<string>>(() => new Set());
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [overIdx, setOverIdx] = useState<number | null>(null);
  const [entered, setEntered] = useState(false);

  const rackRef = useRef<HTMLDivElement>(null);
  const rackThumbRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const clampRef = useRef<HTMLDivElement>(null);
  const slotRefs = useRef<SlotRefMap>(new Map());
  const coverRefs = useRef<SlotRefMap>(new Map());
  const prevLeftsRef = useRef<LeftMap>(new Map());
  const prevClampLeftRef = useRef<number | null>(null);
  const pendingLaunchRef = useRef<PendingLaunch | null>(null);
  const flySeqRef = useRef(0);
  const timersRef = useRef<number[]>([]);

  const cur = queue[idx];
  const totalQueueSecs = useMemo(
    () => queue.reduce((sum, t) => sum + (t.duration || 0), 0),
    [queue]
  );

  // Map album/folder name -> first track's fetched art so queued tracks without own art inherit it cleanly
  const albumArtMap = useMemo(() => {
    const m: Record<string, string> = {};
    albums.forEach((a) => {
      const url = arts[a.tracks[0]?.key];
      if (url) m[a.name] = url;
    });
    return m;
  }, [albums, arts]);

  const queueArtFor = (t: LibraryTrack) =>
    arts[t.key] ?? (t.album ? albumArtMap[t.album] : undefined) ?? (t.folder ? albumArtMap[t.folder] : undefined) ?? null;

  const activeAlbumName = cur ? cur.album || cur.folder || "Loose tracks" : null;

  const syncRackThumb = () => {
    const rack = rackRef.current;
    const thumb = rackThumbRef.current;
    if (!rack || !thumb) return;
    const max = rack.scrollWidth - rack.clientWidth;
    if (max <= 2) {
      thumb.style.width = "100%";
      thumb.style.transform = "translateX(0)";
      return;
    }
    const frac = Math.max(0.1, Math.min(1, rack.clientWidth / rack.scrollWidth));
    const ratio = rack.scrollLeft / max;
    const pctW = frac * 100;
    const leftPx = ratio * (1 - frac) * (rack.parentElement?.clientWidth ?? rack.clientWidth);
    thumb.style.width = `${pctW}%`;
    thumb.style.transform = `translate3d(${leftPx}px, 0, 0)`;
  };

  useEffect(() => {
    if (!active) {
      setEntered(false);
      pendingLaunchRef.current = null;
      setFlyCards([]);
      setHiddenIds(new Set());
      setSettledIds(new Set());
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

  useEffect(() => {
    return () => {
      timersRef.current.forEach((id) => window.clearTimeout(id));
      timersRef.current = [];
    };
  }, []);

  const schedule = (fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timersRef.current = timersRef.current.filter((x) => x !== id);
      fn();
    }, ms);
    timersRef.current.push(id);
  };

  const revealTrack = (trackId: string, withSettle: boolean) => {
    setHiddenIds((prev) => {
      if (!prev.has(trackId)) return prev;
      const next = new Set(prev);
      next.delete(trackId);
      return next;
    });
    if (withSettle) {
      setSettledIds((prev) => {
        const next = new Set(prev);
        next.add(trackId);
        return next;
      });
      schedule(() => {
        setSettledIds((prev) => {
          if (!prev.has(trackId)) return prev;
          const next = new Set(prev);
          next.delete(trackId);
          return next;
        });
      }, 220);
    }
  };

  // FLIP existing horizontal queue cards + launch flying sleeves right after React commits DOM layout
  useLayoutEffect(() => {
    const rail = railRef.current;
    const prevLefts = prevLeftsRef.current;
    const nextLefts: LeftMap = new Map();
    const reduced = prefersReducedMotion();

    slotRefs.current.forEach((el, id) => {
      nextLefts.set(id, el.offsetLeft);
    });
    const nextClampLeft = clampRef.current ? clampRef.current.offsetLeft : null;

    const pending = pendingLaunchRef.current;
    const pendingSet = new Set(pending?.ids ?? []);

    if (active && !reduced && prevLefts.size > 0) {
      slotRefs.current.forEach((el, id) => {
        if (pendingSet.has(id)) return;
        const oldX = prevLefts.get(id);
        const newX = nextLefts.get(id);
        if (oldX !== undefined && newX !== undefined) {
          const dx = oldX - newX;
          if (Math.abs(dx) > 1) {
            el.animate(
              [
                { transform: `translate3d(${dx}px, 0, 0)` },
                { transform: "translate3d(0, 0, 0)" },
              ],
              { duration: 300, easing: "cubic-bezier(0.2, 0.9, 0.3, 1)" }
            );
          }
        }
      });

      if (clampRef.current && prevClampLeftRef.current !== null && nextClampLeft !== null) {
        const dx = prevClampLeftRef.current - nextClampLeft;
        if (Math.abs(dx) > 1) {
          clampRef.current.animate(
            [
              { transform: `translate3d(${dx}px, 0, 0)` },
              { transform: "translate3d(0, 0, 0)" },
            ],
            { duration: 300, easing: "cubic-bezier(0.2, 0.9, 0.3, 1)" }
          );
        }
      }
    }

    prevLeftsRef.current = nextLefts;
    prevClampLeftRef.current = nextClampLeft;

    if (!pending || !rail) return;
    pendingLaunchRef.current = null;

    if (reduced || !active) {
      setHiddenIds((prev) => {
        const next = new Set(prev);
        pending.ids.forEach((id) => next.delete(id));
        return next;
      });
      return;
    }

    const firstEl = slotRefs.current.get(pending.ids[0]);
    const lastId = pending.ids[Math.min(pending.ids.length, MAX_FLY) - 1];
    const lastEl = slotRefs.current.get(lastId);

    const maxScroll = Math.max(0, rail.scrollWidth - rail.clientWidth);
    let targetScroll = rail.scrollLeft;

    if (firstEl) {
      if (firstEl.offsetLeft < targetScroll + 20) {
        targetScroll = firstEl.offsetLeft - 20;
      }
      const focusRight = (lastEl ?? firstEl).offsetLeft + (lastEl ?? firstEl).offsetWidth + 38;
      if (focusRight > targetScroll + rail.clientWidth) {
        targetScroll = focusRight - rail.clientWidth;
      }
    }
    const finalScrollLeft = Math.max(0, Math.min(maxScroll, targetScroll));
    const scrollDelta = rail.scrollLeft - finalScrollLeft;

    if (Math.abs(scrollDelta) > 2) {
      rail.scrollTo({ left: finalScrollLeft, behavior: "smooth" });
    }

    const startX = pending.rect.left + pending.rect.width / 2;
    const startY = pending.rect.top + pending.rect.height / 2;
    const flyingSlice = pending.ids.slice(0, MAX_FLY);
    const overflowSlice = pending.ids.slice(MAX_FLY);
    const newCards: FlyCard[] = [];

    flyingSlice.forEach((trackId, k) => {
      const slotEl = slotRefs.current.get(trackId);
      if (!slotEl) {
        revealTrack(trackId, false);
        return;
      }
      const artEl = slotEl.querySelector(".hq-art") as HTMLElement | null;
      const artRect = artEl ? artEl.getBoundingClientRect() : slotEl.getBoundingClientRect();
      const targetX = artRect.left + artRect.width / 2 + scrollDelta;
      const targetY = artRect.top + artRect.height / 2;
      const trackObj = queue.find((t) => t.id === trackId);
      const art = (trackObj ? queueArtFor(trackObj) : null) ?? pending.art;

      newCards.push({
        key: `${++flySeqRef.current}:${trackId}`,
        trackId,
        art,
        title: pending.title,
        startX,
        startY,
        startW: pending.rect.width,
        startH: pending.rect.height,
        targetX,
        targetY,
        targetW: Math.max(40, artRect.width),
        delayMs: k * STAGGER_MS,
        tiltDeg: (k % 2 === 0 ? -1 : 1) * (3.5 + k * 1.1),
      });
    });

    if (newCards.length) {
      setFlyCards((prev) => [...prev, ...newCards]);
    }

    // Overflow tracks (beyond first 4) ripple in cleanly right after the burst lands
    overflowSlice.forEach((trackId, k) => {
      const ms = (flyingSlice.length - 1) * STAGGER_MS + TOTAL_FLY_MS - 120 + k * 35;
      schedule(() => revealTrack(trackId, true), Math.max(80, ms));
    });
  }, [queue, active]);

  const launchAlbumAction = (a: AlbumGroup, mode: "end" | "next") => {
    const coverEl = coverRefs.current.get(a.name);
    const rect = coverEl?.getBoundingClientRect() ?? null;
    const ids = mode === "next" ? p.onPlayAlbumNext(a.tracks) : p.onAddAlbum(a.tracks);
    if (!ids.length) return;

    if (!rect || prefersReducedMotion() || !active) return;

    setHiddenIds((prev) => {
      const next = new Set(prev);
      ids.forEach((id) => next.add(id));
      return next;
    });
    pendingLaunchRef.current = {
      ids,
      rect,
      art: arts[a.tracks[0]?.key] ?? null,
      title: a.name,
      mode,
    };
  };

  const handleFlyLand = (key: string, trackId: string) => {
    setFlyCards((prev) => prev.filter((c) => c.key !== key));
    revealTrack(trackId, true);
  };

  const totalLibTracks = useMemo(
    () => albums.reduce((sum, a) => sum + a.tracks.length, 0),
    [albums]
  );

  return (
    <div className={"pane library" + (active ? " in" : "") + (entered ? " entered" : "")}>
      <div className="lib-frame" />
      <div className="lib-grid-lines" />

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
            <button
              className="search-clr"
              aria-label="Clear search"
              onClick={() => p.onQueryChange("")}
            >
              ×
            </button>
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
            if (Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
              e.currentTarget.scrollLeft += e.deltaY;
            } else {
              e.currentTarget.scrollLeft += e.deltaX;
            }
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
                      onClick={() => p.onStartAlbum(a.tracks)}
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
                      <button className="qbtn" onClick={() => launchAlbumAction(a, "next")}>
                        Play next
                      </button>
                      <button className="qbtn qbtn-queue" onClick={() => launchAlbumAction(a, "end")}>
                        + Queue
                      </button>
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
            {!libCount && (
              <button className="btn go" onClick={p.onLoadFolder}>Load folder</button>
            )}
          </div>
        )}
      </section>

      {/* machined divider ledge + live rack scroll ruler */}
      <div className="ledge">
        <div className="ledge-ruler">
          <div ref={rackThumbRef} className="ledge-thumb" />
        </div>
      </div>

      {/* recessed horizontal queue staging bay */}
      <section className="lib-queue">
        <div className="lib-q-head">
          <div className="tray-meta">
            <h2>Queue Rail</h2>
            <span>{queue.length} · {fmt(totalQueueSecs)}</span>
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

        <div className="hq-well">
          <div
            ref={railRef}
            className="hq-rail"
            onWheel={(e) => {
              if (Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
                e.currentTarget.scrollLeft += e.deltaY;
              } else {
                e.currentTarget.scrollLeft += e.deltaX;
              }
            }}
          >
            <div className="hq-track">
              {queue.map((t, i) => {
                const ti = info(t);
                const img = queueArtFor(t);
                const isNow = i === idx;
                const isHidden = hiddenIds.has(t.id);
                const isSettled = settledIds.has(t.id);
                const dropCls =
                  dragIdx !== null && overIdx === i && dragIdx !== i
                    ? overIdx < dragIdx
                      ? " drop-before"
                      : " drop-after"
                    : "";

                return (
                  <div
                    key={t.id}
                    ref={(el) => {
                      if (el) slotRefs.current.set(t.id, el);
                      else slotRefs.current.delete(t.id);
                    }}
                    draggable
                    onDragStart={(e) => {
                      setDragIdx(i);
                      e.dataTransfer.effectAllowed = "move";
                      e.dataTransfer.setData("text/plain", String(i));
                    }}
                    onDragOver={(e) => {
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "move";
                      setOverIdx(i);
                    }}
                    onDragLeave={() => setOverIdx((o) => (o === i ? null : o))}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (dragIdx !== null) p.onReorder(dragIdx, i);
                      setDragIdx(null);
                      setOverIdx(null);
                    }}
                    onDragEnd={() => {
                      setDragIdx(null);
                      setOverIdx(null);
                    }}
                    className={
                      "hq-slot" +
                      (dragIdx === i ? " dragging" : "") +
                      dropCls
                    }
                  >
                    <div
                      className={
                        "hq-card" +
                        (isNow ? " on" : "") +
                        (isHidden ? " is-hidden" : "") +
                        (isSettled ? " settled" : "")
                      }
                      onClick={() => p.onJump(i)}
                      title={`${ti.title}${ti.artist ? " — " + ti.artist : ""}`}
                    >
                      <div className="hq-vinyl" aria-hidden="true" />
                      <div className="hq-art">
                        {img ? (
                          <img src={img} alt="" />
                        ) : (
                          <div className="hq-blank">{ti.title.slice(0, 2).toUpperCase()}</div>
                        )}
                        {!isNow && (
                          <button
                            className="hq-rm"
                            aria-label="Remove from queue"
                            onMouseDown={(e) => e.stopPropagation()}
                            onClick={(e) => {
                              e.stopPropagation();
                              p.onRemove(i);
                            }}
                          >
                            ×
                          </button>
                        )}
                        {isNow && (
                          <div className="hq-prog">
                            <i style={{ width: `${liveFrac * 100}%` }} />
                          </div>
                        )}
                      </div>
                      <div className="hq-info">
                        <span className="hq-idx">{String(i + 1).padStart(2, "0")}</span>
                        <span className="hq-title">{ti.title}</span>
                        <span className="hq-dur">{t.duration ? fmt(t.duration) : "--:--"}</span>
                      </div>
                    </div>
                  </div>
                );
              })}

              {/* sliding dark-graphite bookend clamp seated on the twin horizontal rails */}
              <div ref={clampRef} className="hq-clamp" aria-hidden="true">
                <i />
              </div>

              {queue.length === 0 && (
                <p className="hq-empty">Rail empty — queue an album above to stage discs.</p>
              )}
            </div>
          </div>
        </div>
      </section>

      {flyCards.map((card) => (
        <FlySleeve key={card.key} card={card} onLand={handleFlyLand} />
      ))}
    </div>
  );
}
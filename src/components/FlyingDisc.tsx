import { useEffect, useRef, useState } from "react";
import type { Spin } from "../scene/Scene";
import type { DiscLaunch } from "../queue/queue";
import { drawVinylDisc, easeInOutCubic, easeOutCubic, getCachedImage, registerImage } from "../lib/media";

export type Transfer = {
  id: number;
  itemId: string;
  trackIdx: number;
  artKey: string;
  origin: DiscLaunch;
  title: string;
  artist: string;
  targetX: number;
  targetY: number;
  targetSize: number;
  phase: "fly" | "fade";
};

const RPM = (100 / 3) * (Math.PI / 30);
const PULL_MS = 260;
const ARC_MS = 540;

export function FlyingDisc({
  transfer,
  artUrl,
  spin,
  onLand,
}: {
  transfer: Transfer;
  artUrl: string | null;
  spin: React.MutableRefObject<Spin>;
  onLand: (id: number, itemId: string, trackIdx: number) => void;
}) {
  const maskRef = useRef<HTMLDivElement>(null);
  const discWrapRef = useRef<HTMLDivElement>(null);
  const spinRef = useRef<HTMLCanvasElement>(null);
  const shadowRef = useRef<HTMLDivElement>(null);
  const onLandRef = useRef(onLand);
  const transferRef = useRef(transfer);
  const spinRefObj = useRef(spin);
  const spinRadRef = useRef(0);
  const landedRef = useRef(false);
  const [img, setImg] = useState<HTMLImageElement | null>(() => getCachedImage(artUrl));

  onLandRef.current = onLand;
  transferRef.current = transfer;
  spinRefObj.current = spin;

  const baseSize = transfer.targetSize;
  const shadowSize = baseSize * 1.18;
  const half = baseSize / 2;
  const shHalf = shadowSize / 2;

  useEffect(() => {
    if (!artUrl) {
      setImg(null);
      return;
    }
    const cached = getCachedImage(artUrl);
    if (cached) {
      setImg(cached);
      return;
    }
    let dead = false;
    const el = new Image();
    if (!artUrl.startsWith("blob:") && !artUrl.startsWith("data:")) el.crossOrigin = "anonymous";
    el.onload = () => {
      if (!dead) {
        registerImage(artUrl, el);
        setImg(el);
      }
    };
    el.src = artUrl;
    return () => {
      dead = true;
    };
  }, [artUrl]);

  useEffect(() => {
    if (!spinRef.current) return;
    drawVinylDisc(spinRef.current, transfer.title, transfer.artist, img, transfer.targetSize);
  }, [transfer.id, transfer.title, transfer.artist, transfer.targetSize, img]);

  useEffect(() => {
    landedRef.current = false;
    spinRadRef.current = 0;
    const start = performance.now();
    let prev = start;
    let raf = 0;

    const o0 = transferRef.current.origin;
    const rOrigin = o0.size / 2;
    const rightEdge = o0.slotRightX ?? o0.x + rOrigin;
    const projLeft = (deg: number) => {
      const rad = (deg * Math.PI) / 180;
      return rOrigin * Math.cos(rad) * (900 / (900 + rOrigin * Math.sin(rad)));
    };
    const projRight = (deg: number) => {
      const rad = (deg * Math.PI) / 180;
      return rOrigin * Math.cos(rad) * (900 / (900 - rOrigin * Math.sin(rad)));
    };
    let pullTilt = 46;
    let pullEndX = rightEdge + projLeft(pullTilt) + 4;
    if (pullEndX + projRight(pullTilt) > window.innerWidth - 14) {
      pullTilt = 64;
      const desired = rightEdge + projLeft(pullTilt) + 2;
      const maxInside = window.innerWidth - projRight(pullTilt) - 10;
      pullEndX = Math.max(o0.x + 28, Math.min(maxInside, desired));
    }
    const initClipLeft = Math.max(0, rightEdge);

    const frame = (now: number) => {
      const tr = transferRef.current;
      const dt = Math.min(0.05, (now - prev) / 1000);
      prev = now;
      const elapsed = now - start;

      const wrap = discWrapRef.current;
      const disc = spinRef.current;
      const sh = shadowRef.current;
      const mask = maskRef.current;
      if (!wrap || !disc || !sh || !mask) {
        raf = requestAnimationFrame(frame);
        return;
      }

      const o = tr.origin;
      let cx = o.x;
      let cy = o.y;
      let size = o.size;
      let rotY = 0;
      let lift = 0;
      let shadowAlpha = 0;

      if (elapsed < PULL_MS) {
        const e = easeOutCubic(Math.min(1, elapsed / PULL_MS));
        cx = o.x + (pullEndX - o.x) * e;
        rotY = pullTilt * e;
        mask.style.clipPath = `inset(0px 0px 0px ${initClipLeft}px)`;
      } else if (elapsed < PULL_MS + ARC_MS) {
        const p = Math.min(1, (elapsed - PULL_MS) / ARC_MS);
        const e = easeInOutCubic(p);
        const p0x = pullEndX;
        const p0y = o.y;
        const p2x = tr.targetX;
        const p2y = tr.targetY;
        const cpx = (p0x + p2x) * 0.5 + 48;
        const cpy = Math.min(p0y, p2y) - 64;
        const omt = 1 - e;
        cx = omt * omt * p0x + 2 * omt * e * cpx + e * e * p2x;
        cy = omt * omt * p0y + 2 * omt * e * cpy + e * e * p2y;
        size = o.size + (tr.targetSize - o.size) * e;
        rotY = pullTilt * (1 - easeOutCubic(Math.min(1, p / 0.65)));
        lift = Math.sin(p * Math.PI);
        spinRadRef.current += (0.7 + (RPM - 0.7) * e) * dt;
        mask.style.clipPath = "none";
        shadowAlpha = 0.46 * lift;
      } else {
        cx = tr.targetX;
        cy = tr.targetY;
        size = tr.targetSize;
        spinRadRef.current += RPM * dt;
        mask.style.clipPath = "none";
        if (!landedRef.current) {
          landedRef.current = true;
          spinRefObj.current.current.angle = spinRadRef.current;
          spinRefObj.current.current.speed = RPM;
          onLandRef.current(tr.id, tr.itemId, tr.trackIdx);
        }
      }

      const drawnSize = size * (1 + 0.06 * lift);
      const sc = drawnSize / tr.targetSize;
      const bHalf = tr.targetSize / 2;
      const sHalf = (tr.targetSize * 1.18) / 2;

      wrap.style.transform = `translate3d(${cx - bHalf}px, ${cy - bHalf}px, 0) perspective(900px) rotateY(${rotY}deg) scale(${sc})`;
      disc.style.transform = `rotate(${(spinRadRef.current * 180) / Math.PI}deg)`;
      sh.style.opacity = String(shadowAlpha);
      sh.style.transform = `translate3d(${cx - sHalf + 3 + 22 * lift}px, ${cy - sHalf + 4 + 30 * lift}px, 0) perspective(900px) rotateY(${rotY}deg) scale(${sc * (0.97 + 0.08 * lift)})`;

      raf = requestAnimationFrame(frame);
    };

    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [transfer.id]);

  const initSc = transfer.origin.size / baseSize;
  const initClipLeft = Math.max(0, transfer.origin.slotRightX ?? transfer.origin.x + transfer.origin.size / 2);

  return (
    <div className={"fly-layer" + (transfer.phase === "fade" ? " fade" : "")}>
      <div ref={maskRef} className="fly-mask" style={{ clipPath: `inset(0px 0px 0px ${initClipLeft}px)` }}>
        <div
          ref={shadowRef}
          className="fly-shadow"
          style={{ width: shadowSize, height: shadowSize, opacity: 0, transform: `translate3d(${transfer.origin.x - shHalf}px, ${transfer.origin.y - shHalf}px, 0) scale(${initSc})` }}
        />
        <div
          ref={discWrapRef}
          className="fly-disc-wrap"
          style={{ width: baseSize, height: baseSize, transform: `translate3d(${transfer.origin.x - half}px, ${transfer.origin.y - half}px, 0) scale(${initSc})` }}
        >
          <canvas ref={spinRef} className="fly-disc" />
          <div className="fly-sheen" />
        </div>
      </div>
    </div>
  );
}

import { useEffect, useRef, useState } from "react";

const SET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .-/";
export const FLAP_MAX = 20;
const FLIP_STEPS = 6;
const FLIP_TICK_MS = 50;
const STAGGER_MS = 35;
const EXIT_MS = 180;

function Cell({
  ch,
  delay,
  fresh,
  exiting,
}: {
  ch: string;
  delay: number;
  fresh: boolean;
  exiting: boolean;
}) {
  const [shown, setShown] = useState(fresh && ch !== " " ? " " : ch);
  const [k, setK] = useState(0);
  const [entering, setEntering] = useState(fresh);
  const shownRef = useRef(shown);
  shownRef.current = shown;

  useEffect(() => {
    if (!fresh) return;
    const raf = requestAnimationFrame(() => setEntering(false));
    return () => cancelAnimationFrame(raf);
  }, [fresh]);

  useEffect(() => {
    if (shownRef.current === ch) return;
    let n = 0;
    let id = 0;
    const t = window.setTimeout(() => {
      id = window.setInterval(() => {
        n++;
        setK((x) => x + 1);
        if (n >= FLIP_STEPS) {
          setShown(ch);
          clearInterval(id);
        } else {
          setShown(SET[Math.floor(Math.random() * SET.length)]);
        }
      }, FLIP_TICK_MS);
    }, delay);
    return () => {
      clearTimeout(t);
      clearInterval(id);
    };
  }, [ch, delay]);

  const cls = "cell" + (entering ? " entering" : "") + (exiting ? " exiting" : "");

  return (
    <span className={cls}>
      <b key={k}>{shown}</b>
    </span>
  );
}

export function Flap({ text, base = 0, min = 5 }: { text: string; base?: number; min?: number }) {
  const t = (text.length > FLAP_MAX ? text.slice(0, FLAP_MAX - 1) + "…" : text).toUpperCase();
  const cs = [...t];
  const targetLen = Math.max(min, cs.length);

  const [len, setLen] = useState(targetLen);
  const [exiting, setExiting] = useState(false);
  const prevTargetRef = useRef(targetLen);
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
  }, []);

  useEffect(() => {
    const prevLen = prevTargetRef.current;
    prevTargetRef.current = targetLen;

    if (targetLen >= len) {
      setExiting(false);
      setLen(targetLen);
      return;
    }

    setExiting(false);
    const lastIdx = Math.max(prevLen, len) - 1;
    const flipDoneMs = base + lastIdx * STAGGER_MS + FLIP_STEPS * FLIP_TICK_MS;

    const collapseTimer = window.setTimeout(() => {
      setExiting(true);
    }, flipDoneMs);

    const unmountTimer = window.setTimeout(() => {
      setExiting(false);
      setLen(targetLen);
    }, flipDoneMs + EXIT_MS);

    return () => {
      clearTimeout(collapseTimer);
      clearTimeout(unmountTimer);
    };
  }, [targetLen, base]);

  const renderLen = Math.max(len, targetLen);

  return (
    <div className="flap">
      {Array.from({ length: renderLen }, (_, i) => (
        <Cell
          key={i}
          ch={cs[i] ?? " "}
          delay={base + i * STAGGER_MS}
          fresh={mountedRef.current}
          exiting={exiting && i >= targetLen}
        />
      ))}
    </div>
  );
}
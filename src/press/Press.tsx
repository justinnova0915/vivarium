import { useEffect, useState } from "react";
import Button from "../Button";
import { Flap } from "../Flap";
import { fileUrl, imageMime } from "../tauri";
import PressScene from "./PressScene";
import type { PressState } from "./usePress";
import "./press.css";

type Props = {
  open: boolean;
  state: PressState;
  onStart: (url: string) => void;
  onReset: () => void;
  /** The reveal has finished: add the files to the library. */
  onFiled: (state: PressState) => void;
  onClose: () => void;
};

export default function Press({ open, state, onStart, onReset, onFiled, onClose }: Props) {
  const [url, setUrl] = useState("");
  const [skip, setSkip] = useState(0);
  const [artUrl, setArtUrl] = useState<string | null>(null);
  const [win, setWin] = useState({ w: innerWidth, h: innerHeight });
  const [visited, setVisited] = useState(false);

  useEffect(() => {
    if (open) setVisited(true);
  }, [open]);
  useEffect(() => {
    const f = () => setWin({ w: innerWidth, h: innerHeight });
    addEventListener("resize", f);
    return () => removeEventListener("resize", f);
  }, []);

  const thumb = state.files[state.files.length - 1]?.thumb ?? null;
  useEffect(() => {
    setArtUrl(null);
    if (!thumb) return;
    let dead = false;
    let made = "";
    fileUrl(thumb, imageMime(thumb))
      .then((u) => {
        made = u;
        if (!dead) setArtUrl(u);
      })
      .catch(() => {});
    return () => {
      dead = true;
      if (made) URL.revokeObjectURL(made);
    };
  }, [thumb]);

  const { stage } = state;
  const heading = { idle: "vinyl press", pressing: "pressing", ready: "pressed", error: "bad press" }[stage];

  return (
    <div className={"pane press" + (open ? " in" : "")} aria-hidden={!open} {...(open ? {} : { inert: true })}>
      {visited && (
        <PressScene
          state={state}
          artUrl={artUrl}
          visible={open}
          skip={skip}
          onDone={() => {
            onFiled(state);
            setUrl("");
            onReset();
          }}
        />
      )}

      <div className="title">
        <Flap text={heading} min={6} />
        {state.title && <p className="full">{state.title}</p>}
        {state.artist && <p className="album">{state.artist}</p>}
        {state.total > 1 && <p className="album sub">{`${state.index + 1} of ${state.total}`}</p>}
        {state.failed > 0 && <p className="album sub">{`${state.failed} failed`}</p>}
        {stage === "error" && <p className="full">{state.error}</p>}
      </div>

      <nav className="nav">
        <Button onClick={onClose}>Library</Button>
      </nav>

      {stage !== "idle" && (
        <dl className="read">
          <div><dt>Progress</dt><dd>{Math.floor(state.progress * 100)}<small>%</small></dd></div>
          <div><dt>Speed</dt><dd>{state.speed || "--"}</dd></div>
          <div><dt>Size</dt><dd>{state.size || "--"}</dd></div>
          <div><dt>Time left</dt><dd>{state.eta || "--"}</dd></div>
        </dl>
      )}

      {stage === "idle" && (
        <div className="press-entry">
          <input
            className="press-input"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && onStart(url)}
            placeholder="Paste a link..."
            aria-label="Link to download"
            spellCheck={false}
          />
          <Button variant="go" onClick={() => onStart(url)}>Press</Button>
        </div>
      )}
      {stage === "ready" && (
        <div className="transport">
          <Button onClick={() => setSkip((n) => n + 1)}>Skip</Button>
        </div>
      )}
      {stage === "error" && (
        <div className="transport">
          <Button variant="go" onClick={() => onStart(state.url)}>Retry</Button>
          <Button onClick={onReset}>Discard</Button>
        </div>
      )}
    </div>
  );
}

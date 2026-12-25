import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

const LIGHT = { x: -300, y: 400, z: 300 };

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "default" | "go";
  activeDot?: boolean;
}

export function Button({
  variant = "default",
  activeDot = false,
  className = "",
  style,
  children,
  onPointerDown,
  onPointerUp,
  onPointerLeave,
  ...rest
}: ButtonProps) {
  const ref = useRef<HTMLButtonElement>(null);
  const [pressed, setPressed] = useState(false);
  const [shadow, setShadow] = useState({ x: 2, y: 2 });

	const MAX_SHADOW = 3;

	const updateShadow = useCallback(() => {
		const el = ref.current;
		if (!el) return;
		const r = el.getBoundingClientRect();
		const bx = r.left + r.width / 2;
		const by = r.top + r.height / 2;

		const lx = window.innerWidth / 2 + LIGHT.x;
		const ly = window.innerHeight / 2 - LIGHT.y;

		const dx = bx - lx;
		const dy = by - ly + 260;
		const len = Math.hypot(dx, dy) || 1;

		setShadow({
			x: (dx / len) * MAX_SHADOW,
			y: (dy / len) * MAX_SHADOW,
		});
	}, []);

  useLayoutEffect(() => {
    updateShadow();
  }, [updateShadow]);

  useEffect(() => {
    window.addEventListener("resize", updateShadow);
    return () => window.removeEventListener("resize", updateShadow);
  }, [updateShadow]);

  const isGo = variant === "go";
  const color = isGo ? "#b83714" : "#b5b4ae";

  let boxShadow = "none";
  if (!pressed) {
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(shadow.x), Math.abs(shadow.y))));
    const layers: string[] = [];
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      layers.push(`${(shadow.x * t).toFixed(2)}px ${(shadow.y * t).toFixed(2)}px 0 ${color}`);
    }
    boxShadow = layers.join(", ");
  }

  return (
    <button
      ref={ref}
      type={rest.type ?? "button"}
      className={`btn ${isGo ? "go" : ""} ${activeDot ? "active-dot" : ""} ${className}`.trim()}
      onPointerDown={(e) => {
        setPressed(true);
        onPointerDown?.(e);
      }}
      onPointerUp={(e) => {
        setPressed(false);
        onPointerUp?.(e);
      }}
      onPointerLeave={(e) => {
        setPressed(false);
        onPointerLeave?.(e);
      }}
      style={{
        boxShadow,
        transform: pressed ? `translate(${shadow.x.toFixed(2)}px, ${shadow.y.toFixed(2)}px)` : "none",
        ...style,
      }}
      {...rest}
    >
      {children}
    </button>
  );
}

export default Button;
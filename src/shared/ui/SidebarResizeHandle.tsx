import { useEffect, useRef } from "react";
import type { PointerEvent } from "react";
import styles from "./SidebarResizeHandle.module.css";

// Mirrors the whiteboard splitter: drag previews are transient; release or
// keyboard commits, while Escape, cancellation or lost capture restore width.
export function SidebarResizeHandle({
  label,
  controls,
  side,
  min,
  max,
  value,
  onPreview,
  onCommit,
}: {
  label: string;
  controls: string;
  side: "left" | "right";
  min: number;
  max: number;
  value: number;
  onPreview: (width: number | null) => void;
  onCommit: (width: number) => void;
}) {
  const drag = useRef<{ id: number; x: number; width: number } | null>(null);
  const frame = useRef(0);
  useEffect(
    () => () => {
      if (frame.current) {
        cancelAnimationFrame(frame.current);
      }
      onPreview(null);
    },
    [onPreview],
  );
  const sign = side === "left" ? 1 : -1;
  const clamp = (n: number) => Math.max(min, Math.min(max, Math.round(n)));
  function cancel(id?: number) {
    if (!drag.current || (id !== undefined && drag.current.id !== id)) {
      return;
    }
    drag.current = null;
    cancelAnimationFrame(frame.current);
    onPreview(null);
  }
  function resize(e: PointerEvent<HTMLDivElement>, finish: boolean) {
    const start = drag.current;
    if (!start || start.id !== e.pointerId) {
      return;
    }
    const next = clamp(start.width + sign * (e.clientX - start.x));
    cancelAnimationFrame(frame.current);
    if (finish) {
      drag.current = null;
      onCommit(next);
      onPreview(null);
    } else {
      frame.current = requestAnimationFrame(() => onPreview(next));
    }
  }
  return (
    <div
      className={styles.handle}
      data-side={side}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-controls={controls}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-valuetext={`${value} pixels wide`}
      tabIndex={0}
      title="Drag or use arrow keys to resize"
      onPointerDown={(e) => {
        if (!e.isPrimary || e.button !== 0 || drag.current) {
          return;
        }
        e.preventDefault();
        e.currentTarget.focus({ preventScroll: true });
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { id: e.pointerId, x: e.clientX, width: value };
      }}
      onPointerMove={(e) => resize(e, false)}
      onPointerUp={(e) => resize(e, true)}
      onPointerCancel={(e) => cancel(e.pointerId)}
      onLostPointerCapture={(e) => cancel(e.pointerId)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) {
          return;
        }
        if (e.key === "Escape" && drag.current) {
          e.preventDefault();
          e.stopPropagation();
          cancel();
          return;
        }
        if (drag.current) {
          return;
        }
        const step = sign * (e.shiftKey ? 64 : 16);
        const next = { ArrowLeft: value - step, ArrowRight: value + step, Home: min, End: max }[
          e.key
        ];
        if (next === undefined) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        onCommit(clamp(next));
      }}
    />
  );
}

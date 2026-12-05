import { useEffect, useState } from "react";
import type { RefObject } from "react";
import { z } from "zod";

const preferences = z.object({
  collapsed: z.boolean(),
  width: z.number().int().positive().nullable(),
});
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(n)));

// Desktop geometry is independent for each edge. Compact layouts never
// overwrite desktop preferences, including when a tablet rotates.
export function useSidebarDock(
  side: "left" | "right",
  enabled: boolean,
  panel: RefObject<HTMLElement | null>,
) {
  const key = `fernblick:sidebar:${side}:v1`;
  const [prefs, setPrefs] = useState(() => {
    try {
      return preferences.parse(JSON.parse(localStorage.getItem(key) ?? "null"));
    } catch {
      return { collapsed: false, width: null };
    }
  });
  const [available, setAvailable] = useState(0);
  const [preview, setPreview] = useState<number | null>(null);
  useEffect(() => {
    const parent = panel.current?.parentElement;
    if (!enabled || !parent) {
      return;
    }
    let frame = 0;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) {
        return;
      }
      const next = Math.floor(entry.contentRect.width);
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setAvailable(next));
    });
    observer.observe(parent);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [enabled, panel]);
  const left = side === "left";
  const min = left ? 288 : 160;
  const max = Math.max(
    min,
    left
      ? Math.min(480, Math.floor(available * 0.42))
      : Math.min(400, available - 240, Math.floor(available * 0.55)),
  );
  const initial = left ? clamp(available * 0.26, min, 352) : clamp(available * 0.32, min, 256);
  const value = clamp(preview ?? prefs.width ?? initial, min, max);
  const collapsed = enabled && prefs.collapsed;
  const save = (next: typeof prefs) => {
    setPrefs(next);
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      /* Optional preference. */
    }
  };
  return {
    collapsed,
    width: enabled ? (collapsed ? 52 : value) : undefined,
    toggle: () => save({ ...prefs, collapsed: !collapsed }),
    resize:
      enabled && !collapsed && available > 0
        ? {
            min,
            max,
            value,
            side,
            onPreview: setPreview,
            onCommit: (width: number) => save({ collapsed: false, width }),
          }
        : null,
  };
}

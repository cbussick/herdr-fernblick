import { useEffect, useState } from "react";
import type { RefObject } from "react";
import { z } from "zod";

const preferences = z.object({
  collapsed: z.boolean(),
  width: z.number().int().positive().nullable(),
});
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(n)));

type Dock = "left" | "right" | "files";

function limits(kind: Dock, available: number) {
  if (kind === "files") {
    // Keep room for both the file tree + preview, and a usable chat composer.
    return { min: 416, max: Math.max(416, available - 320), initial: available * 0.6 };
  }
  if (kind === "left") {
    return {
      min: 288,
      max: Math.max(288, Math.min(480, Math.floor(available * 0.42))),
      initial: clamp(available * 0.26, 288, 352),
    };
  }
  return {
    min: 160,
    max: Math.max(160, Math.min(400, available - 240, Math.floor(available * 0.55))),
    initial: clamp(available * 0.32, 160, 256),
  };
}

function useDock(kind: Dock, enabled: boolean, panel: RefObject<HTMLElement | null>) {
  const key = `fernblick:sidebar:${kind}:v1`;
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
  const side: "left" | "right" = kind === "left" ? "left" : "right";
  const { min, max, initial } = limits(kind, available);
  const value = clamp(preview ?? prefs.width ?? initial, min, max);
  const save = (next: typeof prefs) => {
    setPrefs(next);
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      /* Optional preference. */
    }
  };
  return {
    prefs,
    save,
    requestedWidth: preview ?? prefs.width ?? undefined,
    width: enabled ? value : undefined,
    resize:
      enabled && available > 0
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

// Desktop docks remember their own width and rail state.
export function useSidebarDock(
  side: "left" | "right",
  enabled: boolean,
  panel: RefObject<HTMLElement | null>,
) {
  const { prefs, save, width, resize } = useDock(side, enabled, panel);
  const collapsed = enabled && prefs.collapsed;
  return {
    collapsed,
    width: collapsed ? undefined : width,
    resize: collapsed ? null : resize,
    toggle: () => save({ ...prefs, collapsed: !collapsed }),
  };
}

// Ignore any legacy collapsed preference for the tree, but retain its width.
export function useExplorerDock(enabled: boolean, panel: RefObject<HTMLElement | null>) {
  const { width, resize } = useDock("right", enabled, panel);
  return { width, resize };
}

// Opening Files from chat always shows the contents. Only its width is a
// preference; folding an open file is local to that conversation.
export function useFilesDock(panel: RefObject<HTMLElement | null>) {
  const { requestedWidth, resize } = useDock("files", true, panel);
  // Let the parent flex layout track the 60% default immediately while the
  // workspace sidebar moves; the observer supplies the separator's ARIA bounds.
  return { width: requestedWidth, resize };
}

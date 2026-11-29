import { useCallback, useLayoutEffect, useState } from "react";
import { Background, BackgroundVariant, useStoreApi } from "@xyflow/react";
import type { OnMoveStart, ReactFlowState } from "@xyflow/react";

const gridGap = 20;
const gridColor = "#ccd5df";

/** React Flow owns gestures, coordinates, culling and zoom. During a pane drag,
 * keep its measured DOM/SVG scene anchored inside a composited scrollport:
 * screen translation = anchor - scroll. Restore the exact (subpixel) native
 * transform for editing, keyboard focus and all non-drag camera operations.
 */
export function usePanCamera() {
  const store = useStoreApi();
  const [surface, setSurface] = useState<{ pane: HTMLElement; viewport: HTMLElement } | null>(null);
  const start = useCallback<OnMoveStart>(
    (event) => {
      if (event?.type === "mousedown" || event?.type === "touchstart") {
        const pane = store.getState().domNode?.querySelector<HTMLElement>(".react-flow__pane");
        const viewport = pane?.querySelector<HTMLElement>(":scope > .react-flow__viewport");
        if (pane && viewport) {
          setSurface({ pane, viewport });
          return;
        }
      }
      setSurface(null);
    },
    [store],
  );
  const end = useCallback(() => setSurface(null), []);

  useLayoutEffect(() => {
    if (!surface) {
      return;
    }
    const { pane, viewport } = surface;
    const { width, height } = store.getState();
    let anchorX = 0,
      anchorY = 0,
      scale = 0;
    const sync = ([x, y, zoom]: ReactFlowState["transform"]) => {
      let dx = anchorX - x,
        dy = anchorY - y;
      if (zoom !== scale || dx < 0 || dy < 0 || dx > 2 * width || dy > 2 * height) {
        anchorX = x + width;
        anchorY = y + height;
        scale = zoom;
        dx = width;
        dy = height;
        viewport.style.setProperty(
          "--pan-anchor",
          `translate(${anchorX}px, ${anchorY}px) scale(${zoom})`,
        );
        const gap = gridGap * zoom;
        pane.style.setProperty("--pan-grid-gap", `${gap}px`);
        pane.style.setProperty("--pan-grid-offset", `${anchorX % gap}px ${anchorY % gap}px`);
      }
      pane.scrollTo(dx, dy);
    };
    pane.setAttribute("data-scroll-camera", "");
    sync(store.getState().transform);
    const unsubscribe = store.subscribe((next, prev) => {
      if (next.width !== width || next.height !== height) {
        end(); // A resize changes the scroll range; use the ordinary viewport again.
      } else if (next.transform !== prev.transform) {
        sync(next.transform);
      }
    });
    // An interrupted gesture may not deliver React Flow's move-end callback.
    window.addEventListener("blur", end);
    window.addEventListener("pointercancel", end, true);
    window.addEventListener("pointerup", end, true);
    document.addEventListener("visibilitychange", end);
    return () => {
      unsubscribe();
      window.removeEventListener("blur", end);
      window.removeEventListener("pointercancel", end, true);
      window.removeEventListener("pointerup", end, true);
      document.removeEventListener("visibilitychange", end);
      pane.scrollTo(0, 0);
      pane.removeAttribute("data-scroll-camera");
      for (const key of ["--pan-grid-gap", "--pan-grid-offset"]) {
        pane.style.removeProperty(key);
      }
      viewport.style.removeProperty("--pan-anchor");
    };
  }, [surface, store, end]);
  return {
    start,
    end,
    backdrop: surface ? null : (
      <Background variant={BackgroundVariant.Dots} gap={gridGap} size={1} color={gridColor} />
    ),
  };
}

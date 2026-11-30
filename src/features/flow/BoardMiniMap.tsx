import { useLayoutEffect, useRef } from "react";
import { useStore, useStoreApi } from "@xyflow/react";
import type { ReactFlowState } from "@xyflow/react";
import { XYMinimap } from "@xyflow/system";
import type { CanvasNode } from "./model";
import styles from "./Playground.module.css";

type State = ReactFlowState<CanvasNode>;
const panZoomOf = (s: ReactFlowState) => s.panZoom;
const width = 200,
  height = 150,
  inset = 5;

function geometry(state: State) {
  const boxes = [];
  let left = Infinity,
    right = -Infinity,
    top = Infinity,
    bottom = -Infinity;
  for (const n of state.nodeLookup.values()) {
    const w = n.measured.width ?? n.width,
      h = n.measured.height ?? n.height;
    if (n.hidden || !w || !h) {
      continue;
    }
    const { x, y } = n.internals.positionAbsolute;
    const node = n.internals.userNode;
    boxes.push({
      x,
      y,
      w,
      h,
      color: node.type === "primitive" ? node.data.drawing.stroke : node.data.color || "#cbd5e1",
    });
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x + w);
    bottom = Math.max(bottom, y + h);
  }
  return { boxes, left, right, top, bottom };
}

/** One small bitmap and one store subscription. Geometry stays cached while the
 * camera moves; updating the navigation preview doesn't lay out an SVG scene or
 * wake a subscriber for each node. The actual canvas is never rate limited.
 */
export function BoardMiniMap() {
  const ref = useRef<HTMLCanvasElement>(null);
  const store = useStoreApi<CanvasNode>();
  const panZoom = useStore(panZoomOf);
  useLayoutEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx || !panZoom) {
      return;
    }
    let nodes: State["nodes"] | undefined;
    let scene: ReturnType<typeof geometry> | undefined;
    let units = 1,
      frame = 0,
      lastPaint = -Infinity,
      visible = true;
    const paint = (now: number) => {
      frame = 0;
      if (!visible) {
        return;
      }
      // Coalesce a burst, including its trailing sample. Idle boards have no timer.
      if (now - lastPaint < 30) {
        schedule();
        return;
      }
      lastPaint = now;
      const state = store.getState();
      if (!scene || nodes !== state.nodes) {
        nodes = state.nodes;
        scene = geometry(state);
      }
      const [tx, ty, zoom] = state.transform;
      const x = -tx / zoom,
        y = -ty / zoom,
        w = state.width / zoom,
        h = state.height / zoom;
      const left = Math.min(scene.left, x),
        top = Math.min(scene.top, y);
      const right = Math.max(scene.right, x + w),
        bottom = Math.max(scene.bottom, y + h);
      units = Math.max(
        (right - left) / (width - inset * 2),
        (bottom - top) / (height - inset * 2),
        1e-6,
      );
      const ox = width / 2 - (right + left) / (2 * units),
        oy = height / 2 - (bottom + top) / (2 * units);
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      const bw = Math.round(width * dpr),
        bh = Math.round(height * dpr);
      if (canvas.width !== bw || canvas.height !== bh) {
        canvas.width = bw;
        canvas.height = bh;
      }
      ctx.setTransform(bw / width, 0, 0, bh / height, 0, 0);
      ctx.clearRect(0, 0, width, height);
      for (const b of scene.boxes) {
        ctx.fillStyle = b.color;
        ctx.fillRect(ox + b.x / units, oy + b.y / units, b.w / units, b.h / units);
      }
      if (scene.left < x || scene.top < y || scene.right > x + w || scene.bottom > y + h) {
        const viewport = [ox + x / units, oy + y / units, w / units, h / units] as const;
        ctx.beginPath();
        ctx.rect(0, 0, width, height);
        ctx.rect(...viewport);
        ctx.fillStyle = "rgba(160, 160, 160, 0.24)";
        ctx.fill("evenodd");
        ctx.strokeStyle = "#596b85";
        ctx.lineWidth = 1.5;
        ctx.strokeRect(...viewport);
      }
    };
    function schedule() {
      if (!frame && visible) {
        frame = requestAnimationFrame(paint);
      }
    }
    // Use the same mouse, touch, wheel, zoom bounds and pan constraints as React Flow.
    const nav = XYMinimap({
      domNode: canvas,
      panZoom,
      getTransform: () => store.getState().transform,
      getViewScale: () => units,
    });
    const configure = ({ width, height, translateExtent }: State) =>
      nav.update({ width, height, translateExtent, pannable: true, zoomable: true });
    configure(store.getState());
    schedule();
    const unsubscribe = store.subscribe((s, p) => {
      if (s.width !== p.width || s.height !== p.height || s.translateExtent !== p.translateExtent) {
        configure(s);
        schedule();
      } else if (s.transform !== p.transform || s.nodes !== p.nodes) {
        schedule();
      }
    });
    const observer = new ResizeObserver(([entry]) => {
      visible = entry.contentRect.width > 0;
      schedule();
    });
    observer.observe(canvas);
    return () => {
      unsubscribe();
      observer.disconnect();
      cancelAnimationFrame(frame);
      nav.destroy();
    };
  }, [panZoom, store]);
  return (
    <div data-testid="board-minimap" className={styles.minimap}>
      <canvas ref={ref} role="img" aria-label="Mini Map" />
    </div>
  );
}

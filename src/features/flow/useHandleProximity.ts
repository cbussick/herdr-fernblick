import { isDomElement } from "../../shared/lib/dom";
import { useEffect } from "react";
import type { RefObject } from "react";
import { useStore, useStoreApi } from "@xyflow/react";
import { handleSides } from "../../../packages/pi-live-chat/flowHandles";
import type { HandleSide } from "../../../packages/pi-live-chat/flowHandles";

const hoverRadius = 12;
const landingRadius = 24;
const snapRadius = 12;
const sideBias = 4;

type Point = { x: number; y: number };
type Reveal = { node: HTMLElement; side: HandleSide };

function distanceToSide({ x, y }: Point, rect: DOMRect, side: HandleSide) {
  const dx = Math.max(rect.left - x, 0, x - rect.right);
  const dy = Math.max(rect.top - y, 0, y - rect.bottom);
  return side === "top" || side === "bottom"
    ? Math.hypot(dx, y - rect[side])
    : Math.hypot(dy, x - rect[side]);
}

/** Transient hints only: React Flow owns the gesture, valid target and saved connection. */
export function useHandleProximity(canvas: RefObject<HTMLElement | null>, enabled: boolean) {
  const store = useStoreApi();
  const zoom = useStore((s) => s.transform[2]);
  useEffect(() => {
    const root = canvas.current;
    if (!root || !enabled) {
      return;
    }
    let active: Reveal | null = null;
    let hover: Point | null = null;
    let frame = 0;
    const reveal = (next: Reveal | null) => {
      if (active?.node === next?.node && active?.side === next?.side) {
        return;
      }
      active?.node.removeAttribute("data-reveal-side");
      active = next;
      if (next) {
        next.node.dataset.revealSide = next.side;
      }
    };
    const update = () => {
      frame = 0;
      const { connection, domNode } = store.getState();
      let point = hover;
      if (connection.inProgress && domNode) {
        if (connection.isValid && connection.toHandle) {
          // Show the side React Flow will actually connect to, including ties at low zoom.
          const { nodeId, position } = connection.toHandle;
          const node = root.querySelector<HTMLElement>(
            `[data-attachment-node="${CSS.escape(nodeId)}"]`,
          );
          reveal(node ? { node, side: position } : null);
          return;
        }
        const bounds = domNode.getBoundingClientRect();
        point = { x: bounds.left + connection.pointer.x, y: bounds.top + connection.pointer.y };
        if (
          point.x < bounds.left ||
          point.x > bounds.right ||
          point.y < bounds.top ||
          point.y > bounds.bottom
        ) {
          point = null;
        }
      }
      let best: Reveal | null = null;
      if (point) {
        const radius = connection.inProgress ? landingRadius : hoverRadius;
        let score = Infinity;
        // Only mounted components, at most once per paint. No scene reads during pane drags.
        for (const node of root.querySelectorAll<HTMLElement>("[data-attachment-node]")) {
          if (node.dataset.attachmentNode === connection.fromHandle?.nodeId) {
            continue;
          }
          const box = node.getBoundingClientRect();
          if (
            point.x < box.left - radius ||
            point.x > box.right + radius ||
            point.y < box.top - radius ||
            point.y > box.bottom + radius
          ) {
            continue;
          }
          for (const side of handleSides) {
            const distance = distanceToSide(point, box, side);
            const biased =
              distance - (active?.node === node && active.side === side ? sideBias : 0);
            if (distance <= radius && biased < score) {
              best = { node, side };
              score = biased;
            }
          }
        }
      }
      reveal(best);
    };
    const schedule = () => {
      frame ||= requestAnimationFrame(update);
    };
    const clear = () => {
      hover = null;
      cancelAnimationFrame(frame);
      frame = 0;
      reveal(null);
    };
    const move = (event: PointerEvent) => {
      if (store.getState().connection.inProgress) {
        return; // React Flow's connection pointer also handles touch capture and auto-pan.
      }
      if (
        event.buttons ||
        event.pointerType === "touch" ||
        !(isDomElement(event.target) && event.target.closest(".react-flow__pane"))
      ) {
        clear();
        return;
      }
      hover = { x: event.clientX, y: event.clientY };
      schedule();
    };
    const unsubscribe = store.subscribe((next, prev) => {
      if (
        next.connection.inProgress &&
        (next.connection !== prev.connection || next.transform !== prev.transform)
      ) {
        hover = null;
        schedule();
      } else if (prev.connection.inProgress && !next.connection.inProgress) {
        clear();
      } else if (hover && next.transform !== prev.transform) {
        schedule();
      }
    });
    root.addEventListener("pointermove", move);
    root.addEventListener("pointerleave", clear);
    root.addEventListener("pointercancel", clear);
    window.addEventListener("blur", clear);
    return () => {
      clear();
      unsubscribe();
      root.removeEventListener("pointermove", move);
      root.removeEventListener("pointerleave", clear);
      root.removeEventListener("pointercancel", clear);
      window.removeEventListener("blur", clear);
    };
  }, [canvas, enabled, store]);
  // React Flow's native closest-handle search measures in scene units, not CSS pixels.
  return snapRadius / zoom;
}

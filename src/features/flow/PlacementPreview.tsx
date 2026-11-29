import { useLayoutEffect, useRef, useState } from "react";
import { Panel, useReactFlow, useStore } from "@xyflow/react";
import type { XYPosition } from "@xyflow/react";
import { ComponentContent } from "./Components";
import { componentStyle } from "./componentPresentation";
import { catalogEntry } from "./model";
import type { ComponentNode } from "./model";
import styles from "./Playground.module.css";

export type Placement = ComponentNode | "text";

const arrowSteps = new Map<string, XYPosition>([
  ["ArrowLeft", { x: -10, y: 0 }],
  ["ArrowRight", { x: 10, y: 0 }],
  ["ArrowUp", { x: 0, y: -10 }],
  ["ArrowDown", { x: 0, y: 10 }],
]);

function center(rect: DOMRect) {
  return { x: rect.width / 2, y: rect.height / 2 };
}

/** Screen-space overlay: hovering never adds a node, measures the graph or publishes a scene. */
export function PlacementPreview({
  draft,
  initialPointer,
  onPlace,
  onCancel,
}: {
  draft: Placement;
  initialPointer: XYPosition | null;
  onPlace: (point: XYPosition) => void;
  onCancel: () => void;
}) {
  const surface = useRef<HTMLButtonElement>(null);
  const [spot, setSpot] = useState<XYPosition | null>(null);
  const flow = useReactFlow();
  const zoom = useStore((state) => state.transform[2]);
  const name = draft === "text" ? "Text" : catalogEntry(draft.data.kind).name;
  useLayoutEffect(() => {
    const button = surface.current;
    if (!button) {
      return;
    }
    button.focus({ preventScroll: true });
    const rect = button.getBoundingClientRect();
    if (!initialPointer) {
      setSpot(center(rect));
    } else if (document.elementFromPoint(initialPointer.x, initialPointer.y) === button) {
      setSpot({ x: initialPointer.x - rect.left, y: initialPointer.y - rect.top });
    }
  }, [initialPointer]);
  return (
    <>
      <div className={styles["placement-layer"]}>
        <button
          ref={surface}
          data-testid="placement-surface"
          type="button"
          className={styles["placement-surface"]}
          aria-label={`Place ${name}`}
          aria-description="Use arrow keys to move the preview, Enter to place, or Escape to cancel."
          onPointerMove={(event) => {
            if (!event.isPrimary) {
              return;
            }
            const rect = event.currentTarget.getBoundingClientRect();
            setSpot({ x: event.clientX - rect.left, y: event.clientY - rect.top });
          }}
          onPointerLeave={() => setSpot(null)}
          onKeyDown={(event) => {
            const step = arrowSteps.get(event.key);
            if (!step) {
              return;
            }
            event.preventDefault();
            event.stopPropagation();
            const rect = event.currentTarget.getBoundingClientRect();
            const from = spot ?? center(rect);
            setSpot({
              x: Math.max(0, Math.min(rect.width - 1, from.x + step.x)),
              y: Math.max(0, Math.min(rect.height - 1, from.y + step.y)),
            });
          }}
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            const keyboard = spot ?? center(rect);
            const point =
              event.detail === 0
                ? { x: rect.left + keyboard.x, y: rect.top + keyboard.y }
                : { x: event.clientX, y: event.clientY };
            onPlace(flow.screenToFlowPosition(point));
          }}
        />
        {spot && (
          <div
            aria-hidden="true"
            inert
            data-testid="placement-ghost"
            className={styles["placement-ghost"]}
            style={{
              transform: `translate(${spot.x}px, ${spot.y}px) scale(${zoom})`,
              ...(draft === "text" ? undefined : draft.style),
            }}
          >
            {draft === "text" ? (
              "Type here…"
            ) : (
              <div
                className={styles.component}
                data-kind={draft.data.kind}
                style={componentStyle(draft.data)}
              >
                <ComponentContent data={draft.data} />
              </div>
            )}
          </div>
        )}
      </div>
      <Panel position="top-left" className={styles["placement-hint"]}>
        <span role="status">Click or tap to place {name}.</span>
        <button type="button" className={styles.secondary} onClick={onCancel}>
          Cancel
        </button>
      </Panel>
    </>
  );
}

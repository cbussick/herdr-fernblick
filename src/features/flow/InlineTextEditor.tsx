import { useEffect, useRef, useState } from "react";
import { ViewportPortal } from "@xyflow/react";
import { maxTextLength, maxTextLines } from "../../../packages/pi-live-chat/primitiveProtocol";
import type { PrimitiveNode } from "./model";
import styles from "./Playground.module.css";

/** A local draft, never added to the diagram/history until committed. */
export function InlineTextEditor({
  node,
  onFinish,
}: {
  node: PrimitiveNode;
  onFinish: (node: PrimitiveNode | null) => void;
}) {
  const { drawing } = node.data;
  // Match the SVG transform, including older labels that stretch normalized coordinates.
  const textBox = drawing.textBox;
  const scale = textBox
    ? Math.min((node.width ?? textBox[0]) / textBox[0], (node.height ?? textBox[1]) / textBox[1])
    : 1;
  const scaleX = textBox ? scale : (node.width ?? 116) / 116;
  const scaleY = textBox ? scale : (node.height ?? 116) / 116;
  const [text, setText] = useState(drawing.text);
  const [lineLimit, setLineLimit] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const measure = useRef<HTMLSpanElement>(null);
  const finished = useRef(false);
  useEffect(() => {
    input.current?.focus({ preventScroll: true });
  }, []);
  function finish(save: boolean) {
    if (finished.current) {
      return;
    }
    finished.current = true;
    const box = measure.current;
    if (!save || !text.trim() || text === drawing.text || !box) {
      onFinish(null);
      return;
    }
    const next = { ...node, data: { ...node.data, drawing: { ...drawing, text } } };
    if (textBox) {
      const width = Math.min(100_000, box.offsetWidth + 2);
      const height = box.offsetHeight + 2;
      next.data.drawing.textBox = [width, height];
      next.width = Math.max(1, Math.min(100_000, width * scale));
      next.height = Math.max(1, Math.min(100_000, height * scale));
      next.style = { width: next.width, height: next.height };
    }
    onFinish(next);
  }
  return (
    <ViewportPortal>
      <div
        className={`${styles["inline-text"]} ${styles["no-pan"]} ${styles["no-wheel"]}`}
        style={{
          left: node.position.x + (textBox ? 0 : 8 * scaleX),
          top: node.position.y + (textBox ? 0 : 8 * scaleY),
          transform: `scale(${scaleX}, ${scaleY})`,
          fontSize: drawing.fontSize,
          color: drawing.fill === "none" ? drawing.stroke : drawing.fill,
        }}
      >
        <span ref={measure} aria-hidden="true">
          {text}
          {"\u200b"}
        </span>
        <textarea
          ref={input}
          aria-label="Board text"
          aria-description="Enter adds a line. Click away to save, or press Escape to cancel."
          placeholder="Type here…"
          value={text}
          wrap="off"
          rows={1}
          maxLength={maxTextLength}
          onChange={(event) => {
            const next = event.target.value;
            const tooMany = next.split("\n").length > maxTextLines;
            setLineLimit(tooMany);
            if (!tooMany) {
              setText(next);
            }
          }}
          onBlur={() => finish(true)}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.nativeEvent.isComposing) {
              return;
            }
            if (
              event.key === "Escape" ||
              (event.key === "Enter" && (event.ctrlKey || event.metaKey))
            ) {
              event.preventDefault();
              const board = event.currentTarget.closest<HTMLElement>(
                '[data-testid="flow-board-editor"]',
              );
              finish(event.key === "Enter");
              board?.focus({ preventScroll: true });
            }
          }}
        />
        {lineLimit && <small role="status">Up to {maxTextLines} lines per label.</small>}
      </div>
    </ViewportPortal>
  );
}

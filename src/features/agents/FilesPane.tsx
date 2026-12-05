import { useRef } from "react";
import type { ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { SidebarResizeHandle } from "../../shared/ui/SidebarResizeHandle";
import { useFilesDock } from "../../shared/ui/useSidebarDock";
import styles from "./AgentFiles.module.css";

export function FilesPane({
  folded,
  onFold,
  children,
}: {
  folded: boolean;
  onFold: () => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLElement>(null);
  const dock = useFilesDock(panel);
  const label = folded ? "Expand Files pane" : "Collapse Files pane";
  return (
    <aside
      ref={panel}
      className={styles.panel}
      aria-label="Agent files"
      style={{ width: folded ? 24 : dock.width }}
      data-folded={folded || undefined}
    >
      <div className={styles.divider}>
        <button
          type="button"
          className={styles["edge-toggle"]}
          aria-expanded={!folded}
          aria-controls="agent-files"
          aria-label={label}
          title={label}
          onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            onFold();
          }}
        >
          {folded ? <ChevronLeft size={16} aria-hidden /> : <ChevronRight size={16} aria-hidden />}
        </button>
        {!folded && dock.resize && (
          <SidebarResizeHandle {...dock.resize} controls="agent-files" label="Resize Files pane" />
        )}
      </div>
      <div id="agent-files" className={styles.contents} hidden={folded}>
        {children}
      </div>
    </aside>
  );
}

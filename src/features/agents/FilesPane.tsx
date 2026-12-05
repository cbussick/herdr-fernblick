import { useRef } from "react";
import type { ReactNode } from "react";
import { SidebarToggle } from "../../shared/ui/SidebarToggle";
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
  return (
    <aside
      ref={panel}
      className={styles.panel}
      aria-label="Agent files"
      style={{ width: folded ? undefined : dock.width }}
      data-folded={folded || undefined}
    >
      <div className={styles["pane-toolbar"]}>
        <SidebarToggle
          side="right"
          name="Dateibereich"
          open={!folded}
          controls="agent-files"
          onClick={onFold}
        />
      </div>
      {!folded && dock.resize && (
        <div className={styles.divider}>
          <SidebarResizeHandle {...dock.resize} controls="agent-files" label="Resize Files pane" />
        </div>
      )}
      <div id="agent-files" className={styles.contents} hidden={folded}>
        {children}
      </div>
    </aside>
  );
}

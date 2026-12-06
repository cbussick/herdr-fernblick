import { useRef } from "react";
import type { ReactNode } from "react";
import { SidebarResizeHandle } from "../../shared/ui/SidebarResizeHandle";
import { useFilesDock } from "../../shared/ui/useSidebarDock";
import styles from "./AgentFiles.module.css";

export function FilesPane({ children }: { children: ReactNode }) {
  const panel = useRef<HTMLElement>(null);
  const dock = useFilesDock(panel);
  return (
    <aside
      ref={panel}
      id="agent-files"
      className={styles.panel}
      aria-label="Agent files"
      style={{ width: dock.width }}
    >
      {dock.resize && (
        <div className={styles.divider}>
          <SidebarResizeHandle {...dock.resize} controls="agent-files" label="Resize Files pane" />
        </div>
      )}
      {children}
    </aside>
  );
}

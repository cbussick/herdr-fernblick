import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, ChevronRight, FileText, Folder, FolderOpen } from "lucide-react";
import { useExplorerDock } from "../../shared/ui/useSidebarDock";
import { SidebarResizeHandle } from "../../shared/ui/SidebarResizeHandle";
import { AgentPath } from "./AgentPath";
import type { FileScope } from "./AgentPath";
import styles from "./AgentFiles.module.css";

type ExplorerProps = {
  scope: FileScope;
  selected: string | null;
  onSelect: (path: string) => void;
};

function Directory({
  scope,
  path,
  depth,
  selected,
  expanded,
  onToggle,
  onSelect,
}: ExplorerProps & {
  path: string;
  depth: number;
  expanded: ReadonlySet<string>;
  onToggle: (path: string) => void;
}) {
  return (
    <AgentPath scope={scope} path={path}>
      {(data) => {
        if (data.kind !== "directory") {
          return (
            <p className={styles.notice} role="status">
              This folder changed. Reopen Files to refresh the explorer.
            </p>
          );
        }
        return (
          <>
            {data.entries.length === 0 && (
              <p className={styles.notice}>No visible files or folders.</p>
            )}
            <ul className={styles["tree-list"]}>
              {data.entries.map((entry) => {
                const child = path ? `${path}/${entry.name}` : entry.name;
                const open = entry.directory && expanded.has(child);
                return (
                  <li key={entry.name}>
                    <button
                      type="button"
                      className={styles.row}
                      title={child}
                      style={{ paddingInlineStart: `${0.75 + Math.min(depth, 7) * 0.875}rem` }}
                      aria-expanded={entry.directory ? open : undefined}
                      aria-current={!entry.directory && child === selected ? "true" : undefined}
                      onClick={() => (entry.directory ? onToggle(child) : onSelect(child))}
                    >
                      {entry.directory &&
                        (open ? <ChevronDown size={14} /> : <ChevronRight size={14} />)}
                      {entry.directory ? (
                        open ? (
                          <FolderOpen size={16} />
                        ) : (
                          <Folder size={16} />
                        )
                      ) : (
                        <FileText size={16} />
                      )}
                      <span>{entry.name}</span>
                    </button>
                    {open && (
                      <Directory
                        scope={scope}
                        path={child}
                        depth={depth + 1}
                        selected={selected}
                        expanded={expanded}
                        onToggle={onToggle}
                        onSelect={onSelect}
                      />
                    )}
                  </li>
                );
              })}
            </ul>
            {data.truncated && (
              <p className={styles.notice}>Only part of this directory is shown.</p>
            )}
          </>
        );
      }}
    </AgentPath>
  );
}

export function AgentFileExplorer({
  scope,
  selected,
  onSelect,
  phone,
  hidden,
}: ExplorerProps & { phone: boolean; hidden: boolean }) {
  const panel = useRef<HTMLElement>(null);
  const dock = useExplorerDock(!phone, panel);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const treeId = useId();
  useEffect(() => {
    if (!hidden) {
      const current = panel.current?.querySelector<HTMLButtonElement>("button[aria-current]");
      (current ?? panel.current)?.focus({ preventScroll: true });
    }
  }, [hidden]);
  function toggleDirectory(path: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  }
  return (
    <nav
      ref={panel}
      style={{ width: dock.width }}
      hidden={hidden}
      tabIndex={-1}
      className={styles.explorer}
      aria-label="File explorer"
    >
      <h3 className={styles["explorer-heading"]}>File explorer</h3>
      <div className={styles.branches} id={treeId}>
        <Directory
          scope={scope}
          path=""
          depth={0}
          selected={selected}
          expanded={expanded}
          onToggle={toggleDirectory}
          onSelect={onSelect}
        />
      </div>
      {dock.resize && (
        <SidebarResizeHandle {...dock.resize} controls={treeId} label="Resize file explorer" />
      )}
    </nav>
  );
}

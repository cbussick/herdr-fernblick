import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, ChevronRight, FileText, Folder, FolderOpen } from "lucide-react";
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

export function AgentFileExplorer({ scope, selected, onSelect }: ExplorerProps) {
  const [open, setOpen] = useState(true);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const treeId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    toggle.current?.focus({ preventScroll: true });
  }, []);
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
      className={styles.explorer}
      data-reading={selected !== null || undefined}
      aria-label="File explorer"
    >
      <button
        className={styles.disclosure}
        type="button"
        ref={toggle}
        aria-expanded={open}
        aria-controls={treeId}
        onClick={() => setOpen(!open)}
      >
        {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />} File explorer
      </button>
      <div className={styles.branches} id={treeId} hidden={!open}>
        <Directory
          scope={scope}
          path=""
          depth={0}
          selected={selected}
          expanded={expanded}
          onToggle={toggleDirectory}
          onSelect={(path) => {
            if (window.matchMedia("(width < 48rem)").matches) {
              toggle.current?.focus({ preventScroll: true });
              setOpen(false);
            }
            onSelect(path);
          }}
        />
      </div>
    </nav>
  );
}

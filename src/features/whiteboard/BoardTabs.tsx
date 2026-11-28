import { useCallback, useState } from "react";
import { Pencil, Plus } from "lucide-react";
import type { BoardTab } from "../../../packages/pi-live-chat/boardProtocol";
import styles from "./Whiteboard.module.css";

interface Props {
  tabs: Array<BoardTab>;
  selected?: string;
  busy: boolean;
  agentWorking: boolean;
  onSelect: (tab: BoardTab) => void;
  onCreate: () => void;
  onRename: (id: string, title: string) => void;
}

export function BoardTabs({
  tabs,
  selected,
  busy,
  agentWorking,
  onSelect,
  onCreate,
  onRename,
}: Props) {
  const [editing, setEditing] = useState<string>();
  const [title, setTitle] = useState("");
  const focusInput = useCallback((node: HTMLInputElement | null) => {
    node?.focus();
    node?.select();
  }, []);
  const revealTab = useCallback((node: HTMLButtonElement | null) => {
    node?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, []);
  const current = tabs.find((tab) => tab.id === selected);
  const rename = () => {
    if (!current) {
      return;
    }
    setTitle(current.title);
    setEditing(current.id);
  };
  return (
    <nav className={styles.tabs} aria-label="Whiteboards">
      <div className={styles["tab-strip"]} role="tablist" aria-label="Conversation boards">
        {tabs.map((tab, i) => (
          <button
            key={tab.id}
            ref={selected === tab.id ? revealTab : undefined}
            type="button"
            role="tab"
            aria-selected={selected === tab.id}
            aria-controls="board-canvas"
            tabIndex={selected === tab.id ? 0 : -1}
            disabled={busy}
            title={tab.title}
            onClick={() => onSelect(tab)}
            onDoubleClick={selected === tab.id ? rename : undefined}
            onKeyDown={(event) => {
              const index = {
                ArrowLeft: (i + tabs.length - 1) % tabs.length,
                ArrowRight: (i + 1) % tabs.length,
                Home: 0,
                End: tabs.length - 1,
              }[event.key];
              if (index === undefined) {
                return;
              }
              event.preventDefault();
              const buttons =
                event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
                  '[role="tab"]',
                );
              buttons?.[index]?.focus();
              onSelect(tabs[index]);
            }}
          >
            <span className={styles["tab-title"]}>{tab.title}</span>
            {agentWorking && tab.agentWorking && (
              <span className={styles["tab-dot"]} aria-label="Agent working here" />
            )}
          </button>
        ))}
      </div>
      <button
        type="button"
        className={styles["tab-action"]}
        disabled={busy || !tabs.length}
        aria-label="New whiteboard"
        title="New whiteboard"
        onClick={onCreate}
      >
        <Plus size={18} />
      </button>
      {current && (
        <button
          type="button"
          className={styles["tab-action"]}
          disabled={busy}
          title="Rename whiteboard"
          aria-label="Rename whiteboard"
          onClick={rename}
        >
          <Pencil size={15} />
        </button>
      )}
      {editing === selected && editing && (
        <form
          className={styles.rename}
          onSubmit={(event) => {
            event.preventDefault();
            const trimmed = title.trim();
            if (trimmed && !busy) {
              setEditing(undefined);
              onRename(editing, trimmed);
            }
          }}
        >
          <input
            ref={focusInput}
            aria-label="Whiteboard name"
            value={title}
            maxLength={80}
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setEditing(undefined);
              }
            }}
          />
          <button type="submit" disabled={!title.trim() || busy}>
            Save
          </button>
          <button type="button" onClick={() => setEditing(undefined)}>
            Cancel
          </button>
        </form>
      )}
    </nav>
  );
}

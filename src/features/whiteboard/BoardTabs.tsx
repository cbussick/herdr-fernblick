import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ChevronDown, Plus } from "lucide-react";
import type { BoardTab } from "../../../packages/pi-live-chat/boardProtocol";
import styles from "./Whiteboard.module.css";

interface Props {
  tabs: Array<BoardTab>;
  selected?: string;
  busy: boolean;
  agentWorking: boolean;
  onSelect: (tab: BoardTab) => void;
  onDelete: (tab: BoardTab) => void;
  onCreate: () => void;
  onRename: (id: string, title: string) => void;
}

// A sibling button, not a nested control inside the tab. The native popover
// escapes the scrolling strip and handles outside clicks without a backdrop.
function TabMenu({
  title,
  disabled,
  onRename,
  onDelete,
}: {
  title: string;
  disabled: boolean;
  onRename: () => void;
  onDelete: () => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const position = useCallback(() => {
    const rect = trigger.current?.getBoundingClientRect();
    if (rect && menu.current) {
      menu.current.style.setProperty("--tab-menu-right", `${rect.right}px`);
      menu.current.style.top = `${rect.bottom + 4}px`;
    }
  }, []);
  useEffect(() => {
    if (!open) {
      return;
    }
    if (disabled) {
      menu.current?.hidePopover();
      return;
    }
    position();
    window.addEventListener("scroll", position, true);
    window.addEventListener("resize", position);
    return () => {
      window.removeEventListener("scroll", position, true);
      window.removeEventListener("resize", position);
    };
  }, [open, disabled, position]);
  return (
    <>
      <button
        type="button"
        ref={trigger}
        className={styles.chevron}
        popoverTarget={id}
        disabled={disabled}
        aria-label={`Options for ${title}`}
        title={`Options for ${title}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={id}
        onClick={(event) => {
          // Take focus synchronously so a quick Escape dismisses only the menu.
          event.preventDefault();
          const popup = menu.current;
          if (!popup) {
            return;
          }
          if (popup.matches(":popover-open")) {
            popup.hidePopover();
          } else {
            position();
            popup.showPopover();
            popup.querySelector("button")?.focus({ preventScroll: true });
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (!open) {
              event.currentTarget.click();
            }
          }
        }}
      >
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      <div
        ref={menu}
        id={id}
        popover="auto"
        role="menu"
        aria-label="Whiteboard options"
        className={styles["tab-menu"]}
        onToggle={(event) => setOpen(event.newState === "open")}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const items = Array.from(event.currentTarget.querySelectorAll("button"));
            const index = items.indexOf(
              event.currentTarget.querySelector("button:focus") ?? items[0],
            );
            const step = event.key === "ArrowDown" ? 1 : -1;
            items[(index + step + items.length) % items.length]?.focus();
          } else if (event.key === "Escape" || event.key === "Tab") {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
            }
            menu.current?.hidePopover();
            trigger.current?.focus();
          }
        }}
      >
        <button
          type="button"
          role="menuitem"
          disabled={disabled}
          onClick={() => {
            menu.current?.hidePopover();
            onRename();
          }}
        >
          Rename
        </button>
        <button
          type="button"
          role="menuitem"
          data-destructive
          disabled={disabled}
          onClick={() => {
            menu.current?.hidePopover();
            trigger.current?.focus();
            onDelete();
          }}
        >
          Delete whiteboard…
        </button>
      </div>
    </>
  );
}

export function BoardTabs({
  tabs,
  selected,
  busy,
  agentWorking,
  onSelect,
  onCreate,
  onRename,
  onDelete,
}: Props) {
  const [editing, setEditing] = useState<string>();
  const [title, setTitle] = useState("");
  const focusInput = useCallback((node: HTMLInputElement | null) => {
    node?.focus();
    node?.select();
  }, []);
  const tabStrip = useRef<HTMLDivElement>(null);
  const revealTab = useCallback((node: HTMLDivElement | null) => {
    node?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, []);
  const current = tabs.find((tab) => tab.id === selected);
  const renaming = Boolean(editing && editing === selected);
  const rename = () => {
    if (!current) {
      return;
    }
    setTitle(current.title);
    setEditing(current.id);
  };
  return (
    <nav className={styles.tabs} aria-label="Whiteboards">
      <div
        ref={tabStrip}
        className={styles["tab-strip"]}
        role="tablist"
        aria-label="Conversation boards"
        inert={renaming || undefined}
      >
        {tabs.map((tab, i) => (
          <div
            key={tab.id}
            role="presentation"
            className={styles.tab}
            data-selected={tab.id === selected || undefined}
            ref={selected === tab.id ? revealTab : undefined}
          >
            <button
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
                  tabStrip.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
                buttons?.[index]?.focus();
                onSelect(tabs[index]);
              }}
            >
              <span className={styles["tab-title"]}>{tab.title}</span>
              {agentWorking && tab.agentWorking && (
                <span className={styles["tab-dot"]} aria-label="Agent working here" />
              )}
            </button>
            {tab.id === selected && (
              <TabMenu
                title={tab.title}
                disabled={busy || renaming}
                onRename={rename}
                onDelete={() => onDelete(tab)}
              />
            )}
          </div>
        ))}
      </div>
      <button
        type="button"
        className={styles["tab-action"]}
        disabled={busy || renaming || !tabs.length}
        aria-label="New whiteboard"
        title="New whiteboard"
        onClick={onCreate}
      >
        <Plus size={18} />
      </button>
      {renaming && editing && (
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

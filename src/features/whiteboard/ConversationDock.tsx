import { PanelRightClose, PanelRightOpen, PanelBottomClose, PanelBottomOpen } from "lucide-react";
import { useRef } from "react";
import type { ReactNode } from "react";
import type { WhiteboardProps, BoardChat } from "./Whiteboard";
import { useConversationSize } from "./useConversationSize";
import styles from "./ConversationDock.module.css";

interface ConversationDockProps {
  renderConversation: WhiteboardProps["renderConversation"];
  board: BoardChat;
  activity: {
    message: string;
    detail?: ReactNode;
    warning: boolean;
    action?: ReactNode;
  };
  recovery?: ReactNode;
}
export function ConversationDock({
  renderConversation,
  board,
  activity,
  recovery,
}: ConversationDockProps) {
  const dock = useRef<HTMLElement>(null);
  const size = useConversationSize(dock);
  const { expanded } = size;
  const expandButton = useRef<HTMLButtonElement>(null);
  return (
    <section
      ref={dock}
      id="whiteboard-conversation-panel"
      className={styles.dock}
      style={size.style}
      data-resizing={size.dragging || undefined}
      data-ui="conversation-dock"
      data-testid="whiteboard-conversation"
      data-expanded={size.fullHeight || undefined}
      aria-label="Whiteboard conversation"
      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          expanded &&
          !event.defaultPrevented &&
          !document.querySelector(
            'dialog:modal, [popover]:popover-open, [data-ui="annotation-popover"], [data-ui="annotation-action"]',
          ) &&
          !event.nativeEvent.isComposing
        ) {
          event.preventDefault();
          event.stopPropagation();
          size.collapse();
          expandButton.current?.focus();
        }
      }}
    >
      <header
        className={styles.activity}
        data-testid="whiteboard-activity"
        data-warning={activity.warning || undefined}
      >
        <div className={styles["resize-row"]}>
          <button
            ref={expandButton}
            className={styles.toggle}
            title={expanded ? "Collapse conversation" : "Expand conversation"}
            type="button"
            aria-expanded={expanded}
            aria-controls="whiteboard-chat"
            aria-label={expanded ? "Collapse conversation" : "Expand conversation"}
            onClick={size.toggle}
          >
            <span className={styles["side-icon"]} aria-hidden="true">
              {expanded ? <PanelRightClose size={20} /> : <PanelRightOpen size={20} />}
            </span>
            <span className={styles["bottom-icon"]} aria-hidden="true">
              {expanded ? <PanelBottomClose size={20} /> : <PanelBottomOpen size={20} />}
            </span>
          </button>
          <div
            {...size.separator}
            className={styles.resize}
            data-testid="whiteboard-conversation-resize"
            title="Drag or use arrow keys to resize conversation"
          >
            <span className={styles.grip} aria-hidden="true" />
          </div>
        </div>
        <div className={styles["activity__text"]} role={activity.warning ? "alert" : "status"}>
          {activity.message && <p>{activity.message}</p>}
          {activity.detail}
        </div>
        {activity.action}
      </header>
      {recovery}
      <div id="whiteboard-chat" className={styles.chat}>
        {renderConversation(board)}
      </div>
    </section>
  );
}

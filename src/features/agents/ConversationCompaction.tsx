import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { sameTarget } from "../../../packages/pi-live-chat/protocol";
import type { Target } from "../../../packages/pi-live-chat/protocol";
import { BranchIcon, MoreIcon } from "../../shared/ui/Icons";
import { ConversationSettings } from "./ConversationSettings";
import type { ConversationSettingsProps } from "./ConversationSettings";
import { ConversationActionsMenu } from "./ConversationActionsMenu";
import { StateNotice } from "../../shared/ui/StateFeedback";
import styles from "./ConversationCompaction.module.css";

interface Props {
  target?: Target;
  settings?: ConversationSettingsProps;
  enabled: boolean;
  connected: boolean;
  locked: boolean;
  supported: boolean;
  pending: boolean;
  notice?: { text: string; error: boolean };
  onCompact: (target: Target) => void;
  canOpenTree?: boolean;
  onOpenTree?: () => void;
  children: (action: ReactNode) => ReactNode;
}

export function ConversationCompaction({
  target,
  settings,
  enabled,
  connected,
  locked,
  supported,
  pending,
  notice,
  onCompact,
  canOpenTree,
  onOpenTree,
  children,
}: Props) {
  const [confirmation, setConfirmation] = useState<Target | null>(null);
  const explanationId = useId();
  const panelId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (confirmation) {
      confirmButton.current?.focus();
    }
  }, [confirmation]);
  // A confirmation belongs to the target that was visible when it opened.
  if (confirmation && (!connected || !target || !sameTarget(target, confirmation))) {
    setConfirmation(null);
  }
  function cancel() {
    setConfirmation(null);
    trigger.current?.focus();
  }
  const disabledReason = !connected
    ? "Connect to Pi to compact this conversation."
    : !supported
      ? "Run /reload in Pi to enable compaction."
      : pending
        ? "Compaction is already in progress."
        : !enabled
          ? "Available when Pi is idle and no other action is in progress."
          : undefined;
  return (
    <>
      <ConversationSettings settings={settings} triggerRef={trigger}>
        {(settingsActions) => (
          <ConversationActionsMenu
            label="Conversation actions"
            triggerLabel="More conversation actions"
            triggerUi="conversation-actions-button"
            triggerIcon={<MoreIcon />}
            contextKey={connected ? JSON.stringify(target) : "disconnected"}
            triggerRef={trigger}
            disabled={locked}
            actions={[
              ...(onOpenTree
                ? [
                    {
                      id: "tree",
                      label: "Tree",
                      icon: <BranchIcon />,
                      disabledReason: canOpenTree
                        ? undefined
                        : "Connect to Pi and finish the current action to browse the tree.",
                      onSelect: onOpenTree,
                    },
                  ]
                : []),
              ...settingsActions,
              {
                id: "compact",
                label: "Compact conversation",
                description: "Summarize older context to make room.",
                disabledReason,
                onSelect: () => {
                  if (target && enabled && connected && supported && !pending) {
                    setConfirmation(target);
                  }
                },
              },
            ]}
          >
            {children}
          </ConversationActionsMenu>
        )}
      </ConversationSettings>
      {confirmation || pending || notice ? (
        <section
          id={panelId}
          className={styles.compaction}
          data-ui="conversation-compaction"
          aria-label="Conversation compaction"
          onKeyDown={(event) => {
            if (confirmation && event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              cancel();
            }
          }}
        >
          {confirmation ? (
            <div className={styles.confirmation}>
              <p id={explanationId} className={styles.explanation}>
                Summarize older conversation context to make room. This does not clear the
                conversation or start a new session. Your draft and images stay unchanged.
              </p>
              <div className={styles.actions}>
                <button
                  type="button"
                  ref={confirmButton}
                  disabled={!enabled || pending}
                  aria-describedby={explanationId}
                  onClick={() => {
                    onCompact(confirmation);
                    setConfirmation(null);
                  }}
                >
                  Compact now
                </button>
                <button type="button" onClick={cancel}>
                  Cancel
                </button>
              </div>
            </div>
          ) : null}
          {pending && !notice ? (
            <p role="status" className={styles.explanation}>
              Summarizing older context; waiting for Pi to finish…
            </p>
          ) : null}
          {notice ? (
            <StateNotice
              kind={notice.error ? "unavailable" : "info"}
              role={notice.error ? "alert" : "status"}
            >
              {notice.text}
            </StateNotice>
          ) : null}
        </section>
      ) : null}
    </>
  );
}

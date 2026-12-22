import { useMutation, useQueryClient } from "@tanstack/react-query";
import { closePane, closeTab } from "../../shared/api/apiClient";
import { TrashIcon } from "../../shared/ui/Icons";
import styles from "./Dialogs.module.css";

export type CloseScope = "pane" | "tab";

export function CloseActions({ onSelect }: { onSelect: (scope: CloseScope) => void }) {
  return (
    <>
      {(["pane", "tab"] as const).map((scope) => (
        <button
          key={scope}
          type="button"
          className={styles["edit-remove-button"]}
          onClick={() => onSelect(scope)}
        >
          <TrashIcon />
          {`Close this ${scope}`}
        </button>
      ))}
    </>
  );
}

export function CloseConfirmation({
  scope,
  paneId,
  tabId,
  label,
  agentName,
  onCancel,
  onClosed,
}: {
  scope: CloseScope;
  paneId: string;
  tabId: string;
  label: string;
  agentName?: string | null;
  onCancel: () => void;
  onClosed: () => void;
}) {
  const queryClient = useQueryClient();
  const pane = scope === "pane";
  const close = useMutation({
    mutationFn: () => (pane ? closePane(paneId) : closeTab(tabId)),
    retry: false,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["agents"] });
      void queryClient.invalidateQueries({ queryKey: ["saved-chats"] });
      onClosed();
    },
  });
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        close.mutate();
      }}
    >
      <div
        className={`${styles["edit-tab-dialog__icon"]} ${styles["edit-tab-dialog__icon--danger"]}`}
      >
        <TrashIcon />
      </div>
      <h2>
        {pane
          ? `Close pane ${paneId}${agentName ? ` (${agentName})` : ""}?`
          : `Close tab “${label}”?`}
      </h2>
      <p>
        {pane
          ? `This terminal and its running processes will stop. Other panes in “${label}” will stay open. If this is the last pane, the tab will close too.`
          : "Every pane in this tab will close, including all running agents and terminals."}
      </p>
      {close.isError ? <p role="alert">{close.error.message}</p> : null}
      <div className={styles["edit-tab-dialog__actions"]}>
        <button type="button" disabled={close.isPending} onClick={onCancel}>
          Back
        </button>
        <button
          type="submit"
          className={styles["edit-tab-dialog__danger"]}
          disabled={close.isPending}
        >
          {close.isPending ? "Closing…" : `Close ${scope}`}
        </button>
      </div>
    </form>
  );
}

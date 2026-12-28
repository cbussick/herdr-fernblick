import { useMutation, useQueryClient } from "@tanstack/react-query";
import { closePane } from "../../shared/api/apiClient";
import { TrashIcon } from "../../shared/ui/Icons";
import styles from "./Dialogs.module.css";

export function ClosePaneAction({ onSelect }: { onSelect: () => void }) {
  return (
    <button type="button" className={styles["edit-remove-button"]} onClick={onSelect}>
      <TrashIcon />
      Close this pane
    </button>
  );
}

export function CloseConfirmation({
  paneId,
  label,
  agentName,
  onCancel,
  onClosed,
}: {
  paneId: string;
  label: string;
  agentName?: string | null;
  onCancel: () => void;
  onClosed: () => void;
}) {
  const queryClient = useQueryClient();
  const close = useMutation({
    mutationFn: () => closePane(paneId),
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
      <h2>{`Close pane ${paneId}${agentName ? ` (${agentName})` : ""}?`}</h2>
      <p>
        {`This terminal and its running processes will stop. Other panes in “${label}” will stay open. If this is the last pane, the tab will close too.`}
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
          {close.isPending ? "Closing…" : "Close pane"}
        </button>
      </div>
    </form>
  );
}

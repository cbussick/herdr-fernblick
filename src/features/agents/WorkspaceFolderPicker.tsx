import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { getWorkspaceFolders } from "../../shared/api/apiClient";
import { ChevronIcon, FolderIcon } from "../../shared/ui/Icons";
import styles from "./Dialogs.module.css";

export function WorkspaceFolderPicker({
  initialPath,
  onChoose,
  onCancel,
}: {
  initialPath?: string;
  onChoose: (path: string) => void;
  onCancel: () => void;
}) {
  const [path, setPath] = useState(initialPath);
  const heading = useRef<HTMLHeadingElement>(null);
  const listing = useQuery({
    queryKey: ["workspace-folders", path],
    queryFn: ({ signal }) => getWorkspaceFolders(path, signal),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const folder = listing.isSuccess ? listing.data : undefined;
  useEffect(() => {
    heading.current?.focus();
  }, [path]);

  return (
    <div className={styles["new-agent-form"]}>
      <div className={styles["new-agent-form__header"]}>
        <div>
          <h2 id="workspace-folder-heading" ref={heading} tabIndex={-1}>
            Choose a folder
          </h2>
          <p>Browse folders on this VPS.</p>
        </div>
      </div>
      <div className={styles["folder-location"]}>
        <strong aria-live="polite">{folder?.path ?? path ?? "Home folder"}</strong>
        {folder?.parent && (
          <button
            type="button"
            className={styles["new-agent-form__inline-action"]}
            onClick={() => setPath(folder.parent ?? undefined)}
          >
            Up one level
          </button>
        )}
      </div>
      {listing.isPending && <p role="status">Loading folders…</p>}
      {listing.isError && (
        <>
          <p role="alert">{listing.error.message}</p>
          {path !== undefined && (
            <button
              type="button"
              className={styles["new-agent-form__inline-action"]}
              onClick={() => setPath(undefined)}
            >
              Go to home folder
            </button>
          )}
        </>
      )}
      {folder &&
        (folder.folders.length > 0 ? (
          <ul className={styles["folder-list"]} aria-label="Subfolders">
            {folder.folders.map((name) => (
              <li key={name}>
                <button
                  type="button"
                  onClick={() => setPath(`${folder.path === "/" ? "" : folder.path}/${name}`)}
                >
                  <FolderIcon />
                  <span>{name}</span>
                  <ChevronIcon />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          !folder.truncated && <p role="status">No subfolders.</p>
        ))}
      {folder?.truncated && (
        <small>
          Only part of this folder is shown. If your folder is missing, cancel and enter its path.
        </small>
      )}
      <div className={styles["new-agent-form__actions"]}>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="button"
          className={styles["folder-choose"]}
          disabled={!folder}
          onClick={() => folder && onChoose(folder.path)}
        >
          Use this folder
        </button>
      </div>
    </div>
  );
}

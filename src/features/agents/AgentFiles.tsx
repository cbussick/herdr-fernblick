import { useEffect, useRef, useState } from "react";
import { ArrowLeft, FileText, X } from "lucide-react";
import { usePhoneLayout } from "../../shared/ui/usePhoneLayout";
import { FilesPane } from "./FilesPane";
import { AgentFileExplorer } from "./AgentFileExplorer";
import { AgentPath } from "./AgentPath";
import type { Target } from "../../../packages/pi-live-chat/protocol";
import type { FileSource } from "./annotations";
import styles from "./AgentFiles.module.css";

type OnComment = (source: FileSource, anchor: () => DOMRect) => void;

function FilePassage({
  path,
  text,
  canComment,
  onComment,
}: {
  path: string;
  text: string;
  canComment: boolean;
  onComment: OnComment;
}) {
  const [selection, setSelection] = useState<FileSource | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const field = input.current;
    if (!field) {
      return;
    }
    const capture = () => {
      const { value, selectionStart: start, selectionEnd: end } = field;
      const quote = value.slice(start, end);
      if (!quote.trim()) {
        setSelection(null);
        return;
      }
      const firstLine = value.slice(0, start).split("\n").length;
      // A trailing newline does not select any of the following line's text.
      const lastLine = firstLine + quote.replace(/\n$/, "").split("\n").length - 1;
      setSelection({ filePath: path, firstLine, lastLine, quote });
    };
    // Text controls have their own native selection (including touch handles);
    // document.getSelection() describes a different range.
    field.addEventListener("select", capture);
    field.addEventListener("selectionchange", capture);
    return () => {
      field.removeEventListener("select", capture);
      field.removeEventListener("selectionchange", capture);
    };
  }, [path]);
  return (
    <>
      <textarea
        className={styles.source}
        aria-label="File contents"
        readOnly
        wrap="off"
        spellCheck={false}
        value={text.replaceAll(/\r\n?/g, "\n")}
        placeholder="This file is empty."
        ref={input}
      />
      <div className={styles.footer}>
        <span>
          {selection
            ? selection.firstLine === selection.lastLine
              ? `Line ${selection.firstLine}`
              : `Lines ${selection.firstLine}–${selection.lastLine}`
            : "Select text to comment."}
        </span>
        <button
          type="button"
          disabled={!canComment || !selection}
          onClick={(event) => {
            const anchor = event.currentTarget;
            if (selection && canComment) {
              onComment(selection, () => anchor.getBoundingClientRect());
            }
          }}
        >
          Comment on selection
        </button>
      </div>
    </>
  );
}

export function AgentFiles({
  pane,
  target,
  cwd,
  canComment,
  onComment,
  onClose,
  pending,
  open,
}: {
  pane: string;
  target: Target;
  cwd: string;
  canComment: boolean;
  pending: number;
  open: boolean;
  onComment: OnComment;
  onClose: () => void;
}) {
  const scope = { pane, target, cwd };
  const [file, setFile] = useState<{ path: string; visit: number } | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const phone = usePhoneLayout();
  const [browsing, setBrowsing] = useState(true);
  const reading = open && phone && file !== null && !browsing;
  const backToTree = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (reading) {
      backToTree.current?.focus({ preventScroll: true });
    }
  }, [reading]);
  // Keep navigation in memory for this target and cwd, but unmount file reads
  // while closed so reopening shows the current contents from disk.
  if (!open) {
    return null;
  }
  return (
    <FilesPane>
      <header className={styles.header}>
        <div>
          <h2>Files</h2>
          <p title={cwd}>{cwd}</p>
        </div>
        <button type="button" aria-label="Close files" title="Close files" onClick={onClose}>
          <X size={18} />
        </button>
      </header>
      <div className={styles.workbench}>
        <section className={styles.preview} aria-label="File preview" hidden={phone && !reading}>
          {!file && (
            <p className={styles.empty}>Select a file in the explorer to read and annotate it.</p>
          )}
          {file && (
            <>
              <div className={styles.location}>
                {phone ? (
                  <button
                    type="button"
                    ref={backToTree}
                    className={styles["back-to-tree"]}
                    aria-label="Back to file explorer"
                    onClick={() => setBrowsing(true)}
                  >
                    <ArrowLeft size={16} aria-hidden /> Files
                  </button>
                ) : (
                  <FileText size={16} />
                )}
                <h3>{file.path}</h3>
              </div>
              <AgentPath key={file.visit} scope={scope} path={file.path}>
                {(data) =>
                  data.kind === "file" ? (
                    <FilePassage
                      path={`${cwd.replace(/\/+$/, "")}/${file.path}`}
                      text={data.text}
                      canComment={canComment}
                      onComment={onComment}
                    />
                  ) : (
                    <p className={styles.notice} role="status">
                      This file is now a folder. Reopen Files to refresh the explorer.
                    </p>
                  )
                }
              </AgentPath>
            </>
          )}
          {pending > 0 && (
            <button className={styles.review} type="button" onClick={onClose}>
              Back to chat · {pending} pending {pending === 1 ? "comment" : "comments"}
            </button>
          )}
        </section>
        <AgentFileExplorer
          scope={scope}
          selected={file?.path ?? null}
          hidden={reading}
          expanded={expanded}
          onToggle={(path) =>
            setExpanded((current) => {
              const next = new Set(current);
              if (!next.delete(path)) {
                next.add(path);
              }
              return next;
            })
          }
          onSelect={(path) => {
            setFile((current) => ({ path, visit: (current?.visit ?? 0) + 1 }));
            setBrowsing(false);
          }}
        />
      </div>
    </FilesPane>
  );
}

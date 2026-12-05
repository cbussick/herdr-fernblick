import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowUp, ChevronRight, FileText, Folder, X } from "lucide-react";
import { getAgentFile } from "../../shared/api/apiClient";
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
}: {
  pane: string;
  target: Target;
  cwd: string;
  canComment: boolean;
  pending: number;
  onComment: OnComment;
  onClose: () => void;
}) {
  const [path, setPath] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const result = useQuery({
    queryKey: ["agent-files", pane, target, cwd, path],
    queryFn: ({ signal }) => getAgentFile(pane, target, cwd, path, signal),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const data = result.isSuccess ? result.data : undefined;
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, [path]);
  return (
    <aside id="agent-files" className={styles.panel} aria-label="Agent files">
      <header className={styles.header}>
        <div>
          <h2>Files</h2>
          <p title={cwd}>{cwd}</p>
        </div>
        <button type="button" aria-label="Close files" title="Close files" onClick={onClose}>
          <X size={18} />
        </button>
      </header>
      <div className={styles.location}>
        {path && (
          <button
            type="button"
            aria-label="Up one folder"
            title="Up one folder"
            onClick={() => setPath(path.split("/").slice(0, -1).join("/"))}
          >
            <ArrowUp size={16} />
          </button>
        )}
        <h3 ref={heading} tabIndex={-1}>
          {path || "Working directory"}
        </h3>
      </div>
      {result.isPending && (
        <p className={styles.notice} role="status">
          Loading…
        </p>
      )}
      {result.isError && (
        <p className={styles.notice} role="alert">
          {result.error.message}{" "}
          <button
            type="button"
            onClick={() => {
              void result.refetch();
            }}
          >
            Retry
          </button>
        </p>
      )}
      {data?.kind === "directory" && (
        <div className={styles.list}>
          {data.entries.length === 0 && (
            <p className={styles.notice}>No visible files or folders.</p>
          )}
          {data.entries.map((entry) => (
            <button
              type="button"
              key={entry.name}
              onClick={() => setPath(path ? `${path}/${entry.name}` : entry.name)}
            >
              {entry.directory ? <Folder size={17} /> : <FileText size={17} />}
              <span>{entry.name}</span>
              {entry.directory && <ChevronRight size={14} />}
            </button>
          ))}
          {data.truncated && <p className={styles.notice}>Only part of this directory is shown.</p>}
        </div>
      )}
      {data?.kind === "file" && (
        <FilePassage
          key={path}
          path={`${cwd.replace(/\/+$/, "")}/${path}`}
          text={data.text}
          canComment={canComment}
          onComment={onComment}
        />
      )}
      {pending > 0 && (
        <button className={styles.review} type="button" onClick={onClose}>
          Back to chat · {pending} pending {pending === 1 ? "comment" : "comments"}
        </button>
      )}
    </aside>
  );
}

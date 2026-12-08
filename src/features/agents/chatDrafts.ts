import { createContext, useContext, useLayoutEffect, useState, useSyncExternalStore } from "react";
import type { Target } from "../../../packages/pi-live-chat/protocol";
import type { Annotation } from "./annotations";

export type DraftAttachment = { file?: File; id?: string; previewUrl: string };
type DraftState = {
  text: string;
  attachments: Array<DraftAttachment>;
  pendingAnnotations: { owner: Target; entries: Array<Annotation> } | null;
  sending: boolean;
};

// The send and every mounted editor observe the same draft, even if the user
// leaves and returns before an ACK. No transcript, socket or component is kept alive.
export class ChatDraft {
  private state: DraftState;
  private nextAnnotation = 0;
  private listeners = new Set<() => void>();
  readonly uploadedIds = new WeakMap<File, string>();

  constructor(text: string) {
    this.state = { text, attachments: [], pendingAnnotations: null, sending: false };
  }
  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private update(patch: Partial<DraftState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      listener();
    }
  }
  setText(text: string) {
    this.update({ text });
  }
  replaceAttachments(attachments: Array<DraftAttachment>) {
    for (const previous of this.state.attachments) {
      if (previous.file && !attachments.includes(previous)) {
        URL.revokeObjectURL(previous.previewUrl);
        this.uploadedIds.delete(previous.file);
      }
    }
    this.update({ attachments });
  }
  addFiles(files: Array<File>) {
    this.replaceAttachments([
      ...this.state.attachments,
      ...files.map((file) => ({ file, previewUrl: URL.createObjectURL(file) })),
    ]);
  }
  remove(attachment: DraftAttachment) {
    this.replaceAttachments(this.state.attachments.filter((item) => item !== attachment));
  }
  acknowledge(text: string, sent: Array<DraftAttachment>) {
    if (this.state.text === text) {
      this.setText("");
    }
    this.replaceAttachments(this.state.attachments.filter((item) => !sent.includes(item)));
  }
  nextAnnotationId() {
    return `annotation-${++this.nextAnnotation}`;
  }
  replaceAnnotations(pendingAnnotations: DraftState["pendingAnnotations"]) {
    this.update({ pendingAnnotations });
  }
  removeAnnotations(ids: Array<string>) {
    const batch = this.state.pendingAnnotations;
    if (batch) {
      const entries = batch.entries.filter((entry) => !ids.includes(entry.id));
      this.replaceAnnotations(entries.length ? { ...batch, entries } : null);
    }
  }
  beginSend() {
    if (this.state.sending) {
      return false;
    }
    this.update({ sending: true });
    return true;
  }
  endSend() {
    this.update({ sending: false });
  }
}

export const ChatDraftMemory = createContext<Map<string, ChatDraft> | null>(null);

export function useForgetChatDraft() {
  const book = useContext(ChatDraftMemory);
  return (sessionId: string) => {
    book?.get(sessionId)?.replaceAttachments([]);
    book?.delete(sessionId);
  };
}

export function useChatDraft(sessionId: string | undefined, initialText: string) {
  const book = useContext(ChatDraftMemory);
  const [selection, select] = useState(() => ({
    id: sessionId,
    draft: (sessionId && book?.get(sessionId)) || new ChatDraft(initialText),
  }));
  // A fresh pane has no stable ID yet. Promote its existing draft when Pi
  // reports one; never use the pane ID to look up another conversation's text.
  if (sessionId && selection.id !== sessionId) {
    select({
      id: sessionId,
      draft: book?.get(sessionId) ?? (selection.id ? new ChatDraft("") : selection.draft),
    });
  }
  const { id, draft } = selection;
  useLayoutEffect(() => {
    if (book && id) {
      book.set(id, draft);
      return () => {
        const { text, attachments, pendingAnnotations, sending } = draft.snapshot();
        if (
          !text &&
          !attachments.length &&
          !pendingAnnotations &&
          !sending &&
          book.get(id) === draft
        ) {
          book.delete(id);
        }
      };
    }
  }, [id, draft, book]);
  useLayoutEffect(
    () => () => {
      // Cleanup runs on actual draft replacement/unmount, not on ID promotion.
      if (
        draft.snapshot().attachments.length &&
        (!book || !Array.from(book.values()).includes(draft))
      ) {
        draft.replaceAttachments([]);
      }
    },
    [book, draft],
  );
  return { draft, ...useSyncExternalStore(draft.subscribe, draft.snapshot, draft.snapshot) };
}

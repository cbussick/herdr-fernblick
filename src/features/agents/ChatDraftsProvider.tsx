import { useLayoutEffect, useState } from "react";
import type { ReactNode } from "react";
import { ChatDraftMemory } from "./chatDrafts";
import type { ChatDraft } from "./chatDrafts";

export function ChatDraftsProvider({ children }: { children: ReactNode }) {
  const [book] = useState(() => new Map<string, ChatDraft>());
  useLayoutEffect(
    () => () => {
      for (const draft of book.values()) {
        draft.replaceAttachments([]);
      }
      book.clear();
    },
    [book],
  );
  return <ChatDraftMemory.Provider value={book}>{children}</ChatDraftMemory.Provider>;
}

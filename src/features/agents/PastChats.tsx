import { useLayoutEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useForgetChatDraft } from "./chatDrafts";
import { deleteChat, getSavedChats, resumeChat } from "../../shared/api/apiClient";
import type { Agent, SavedChat, Workspace } from "../../shared/api/contracts";
import { ResumeChatDialog } from "./ResumeChatDialog";
import { DeleteChatDialog } from "./DeleteChatDialog";
import { removeWhiteboardDrafts } from "../whiteboard/draftStore";
import { StateIcon } from "../../shared/ui/StateFeedback";
import overviewStyles from "./agentOverview.module.css";
import styles from "./PastChats.module.css";
import { SearchEmptyState } from "../../shared/ui/SearchEmptyState";

export function PastChats({
  query,
  onOpenSession,
  navigationKey,
  workspaces,
  onResumed,
  onRemoved,
  onClearSearch,
}: {
  query: string;
  onOpenSession?: (sessionId: string) => void;
  navigationKey?: string;
  workspaces: Array<Workspace>;

  onResumed: (agent: Agent) => void;
  onRemoved: () => void;
  onClearSearch?: () => void;
}) {
  const client = useQueryClient();
  const [selectedChat, setSelectedChat] = useState<SavedChat | null>(null);
  const [chatToDelete, setChatToDelete] = useState<SavedChat | null>(null);
  const historyRef = useRef<HTMLElement>(null);
  const [cleanupWarning, setCleanupWarning] = useState("");
  const chats = useQuery({
    queryKey: ["saved-chats"],
    queryFn: getSavedChats,
    refetchInterval: (query) => (query.state.data?.indexing ? 1000 : 30_000),
  });
  const owner = useRef({ mounted: true, key: navigationKey, version: 0 });
  useLayoutEffect(() => {
    if (owner.current.key !== navigationKey) {
      owner.current.key = navigationKey;
      owner.current.version++;
    }
  }, [navigationKey]);
  useLayoutEffect(() => {
    const current = owner.current;
    current.mounted = true;
    return () => {
      current.mounted = false;
    };
  }, []);
  const resume = useMutation({
    mutationFn: ({
      id,
      workspaceId,
    }: {
      id: string;
      workspaceId: string;
      navigationVersion: number;
    }) => resumeChat({ id, workspaceId }),
    onSuccess: async (agent, { id, navigationVersion: requestVersion }) => {
      await client.cancelQueries({ queryKey: ["saved-chats"] });
      client.setQueryData(
        ["saved-chats"],
        (current: Awaited<ReturnType<typeof getSavedChats>> | undefined) =>
          current
            ? {
                ...current,
                chats: current.chats.map((chat) =>
                  chat.id === id ? { ...chat, activePaneId: agent.pane_id } : chat,
                ),
              }
            : current,
      );
      void client.invalidateQueries({ queryKey: ["saved-chats"] });
      void client.invalidateQueries({ queryKey: ["agents"] });
      if (owner.current.mounted) {
        setSelectedChat((current) => (current?.id === id ? null : current));
        if (owner.current.version === requestVersion) {
          onResumed(agent);
        }
      }
    },
  });
  const forgetDraft = useForgetChatDraft();
  const deletion = useMutation({
    mutationFn: deleteChat,
    onSuccess: async (result, id) => {
      await client.cancelQueries({ queryKey: ["saved-chats"] });
      client.setQueryData(
        ["saved-chats"],
        (current: Awaited<ReturnType<typeof getSavedChats>> | undefined) =>
          current ? { ...current, chats: current.chats.filter((chat) => chat.id !== id) } : current,
      );
      if (result.sessionId) {
        forgetDraft(result.sessionId);
      }
      setChatToDelete(null);
      onRemoved();
      void client.invalidateQueries({ queryKey: ["saved-chats"] });
      try {
        await removeWhiteboardDrafts(result.sessionId, result.boardIds);
      } catch {
        setCleanupWarning(
          "Session removed, but local whiteboard drafts could not be cleared in this browser.",
        );
      }
    },
  });
  const search = query.trim().toLocaleLowerCase();
  const filtered =
    chats.data?.chats.filter(
      (chat) =>
        !chat.activePaneId &&
        [chat.title, chat.preview, chat.cwd].some((value) =>
          value.toLocaleLowerCase().includes(search),
        ),
    ) ?? [];

  return (
    <>
      <section
        ref={historyRef}
        tabIndex={-1}
        className={styles.history}
        aria-label="Past sessions"
        data-testid="past-chats"
      >
        {cleanupWarning && <p role="status">{cleanupWarning}</p>}
        {(chats.isPending || (chats.data?.indexing && !chats.data.chats.length)) && (
          <div className={overviewStyles["overview-empty"]} role="status" aria-busy="true">
            <StateIcon kind="loading" spinning />
            <p>Loading past sessions…</p>
          </div>
        )}
        {chats.data?.indexing && !!chats.data.chats.length && (
          <p role="status">Refreshing past sessions…</p>
        )}
        {chats.data?.indexError && <p role="alert">{chats.data.indexError}</p>}
        {chats.isError && (
          <div className={styles.error}>
            <p role="alert">{chats.error.message}</p>
            <button type="button" onClick={() => void chats.refetch()} disabled={chats.isFetching}>
              Try again
            </button>
          </div>
        )}
        {chats.isSuccess &&
          !chats.data.indexing &&
          !chats.data.indexError &&
          !filtered.length &&
          (search ? (
            <SearchEmptyState message="No sessions match your search." onClear={onClearSearch} />
          ) : (
            <p>No past sessions yet. Saved sessions appear here after they close.</p>
          ))}
        <ul className={styles.list}>
          {filtered.map((chat) => (
            <li key={chat.id} className={styles.chat} data-testid="saved-chat">
              <h2>
                {chat.sessionId && onOpenSession ? (
                  <button
                    type="button"
                    onClick={() => {
                      if (chat.sessionId) {
                        onOpenSession(chat.sessionId);
                      }
                    }}
                  >
                    {chat.title}
                  </button>
                ) : (
                  chat.title
                )}
              </h2>
              <p className={styles.path} title={chat.cwd}>
                {chat.cwd}
              </p>
              <div className={styles.footer}>
                <time dateTime={chat.updatedAt} title={new Date(chat.updatedAt).toLocaleString()}>
                  {new Date(chat.updatedAt).toLocaleDateString(undefined, {
                    month: "short",
                    day: "numeric",
                    year: "numeric",
                  })}
                </time>
                <div className={styles.actions}>
                  <button
                    type="button"
                    className={styles.delete}
                    disabled={resume.isPending || deletion.isPending}
                    aria-label={`Delete ${chat.title}`}
                    onClick={() => {
                      deletion.reset();
                      setCleanupWarning("");
                      setChatToDelete(chat);
                    }}
                  >
                    Delete
                  </button>
                  <button
                    type="button"
                    disabled={resume.isPending || deletion.isPending}
                    aria-label={`Resume ${chat.title}`}
                    onClick={() => {
                      resume.reset();
                      setSelectedChat(chat);
                    }}
                  >
                    {resume.isPending && resume.variables.id === chat.id ? "Opening…" : "Resume"}
                  </button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      </section>
      {chatToDelete && (
        <DeleteChatDialog
          chat={chatToDelete}
          pending={deletion.isPending}
          error={deletion.isError ? deletion.error.message : undefined}
          onConfirm={() => deletion.mutate(chatToDelete.id)}
          onClose={() => setChatToDelete(null)}
          fallbackFocusRef={historyRef}
        />
      )}
      {selectedChat && (
        <ResumeChatDialog
          key={selectedChat.id}
          chat={selectedChat}
          workspaces={workspaces}
          pending={resume.isPending}
          error={resume.isError ? resume.error.message : undefined}
          onConfirm={(workspaceId) =>
            resume.mutate({
              id: selectedChat.id,
              workspaceId,
              navigationVersion: owner.current.version,
            })
          }
          onClose={() => setSelectedChat(null)}
        />
      )}
    </>
  );
}

import a11yStyles from "../../styles/accessibility.module.css";
import consoleStyles from "./Console.module.css";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import type { Agent, KeyName } from "../../shared/api/contracts";
import {
  MAX_IMAGE_BYTES,
  MAX_VIDEO_BYTES,
  videoTypes,
  videoIdPattern,
  MAX_ATTACHMENTS,
  matchesTarget,
  targetOf,
} from "../../../packages/pi-live-chat/protocol";
import type { Target, ChatMessage } from "../../../packages/pi-live-chat/protocol";
import {
  getAgentLabel,
  getAgentTabLabel,
  getAgentTarget,
  getStatusLabel,
} from "./agentPresentation";
import {
  getAgentOutput,
  sendAgentKey,
  chatCommand,
  uploadAttachment,
  navigateAgentTree,
} from "../../shared/api/apiClient";
import { useChatDraft } from "./chatDrafts";
import type { ChatDraft, DraftAttachment } from "./chatDrafts";
import { useLiveChat } from "./useLiveChat";
import { AgentFiles } from "./AgentFiles";
import { ChatTranscript } from "./ChatTranscript";
import { ImageLightbox, VideoThumbnail } from "./ImageLightbox";
import { PiSessionStatus } from "./PiSessionStatus";
import { TerminalOutput } from "./TerminalOutput";
import { ShellConsole } from "./ShellConsole";
import { useChatAnnotations } from "./useChatAnnotations";
import { AnnotationPopover, AnnotationSelectionAction, AnnotationTray } from "./ChatAnnotations";
import { annotationPrompt } from "./annotations";
import { CloseTabButton } from "./CloseTabButton";
import { ConversationTreeDialog } from "./ConversationTreeDialog";
import { MessageBranchDialog } from "./MessageBranchDialog";
import { SkillComposer } from "./SkillComposer";
import { ConversationCompaction } from "./ConversationCompaction";
import { useConversationCompaction } from "./useConversationCompaction";
import { Whiteboard } from "../whiteboard/Whiteboard";
import { consumeWhiteboardLink, readWhiteboardLink } from "../whiteboard/boardLink";
import { boardApi } from "../whiteboard/boardApi";
import type { BoardChat, BoardSelection } from "../whiteboard/Whiteboard";
import { BackIcon, CloseIcon } from "../../shared/ui/Icons";
import { IconButton, StatusIndicator, TabKindIcon } from "../../shared/ui";
import { StateIcon, StateNotice } from "../../shared/ui/StateFeedback";
import { Snackbar } from "../../shared/ui/Snackbar";

import type { PaneComposer } from "./PaneConsole";

interface AgentConsoleProps {
  composer?: PaneComposer;
  agent: Agent;
  onBack: () => void;
  expectedSessionId?: string;
  suspended?: boolean;
  routeView?: "chat" | "terminal" | "whiteboard";
  onSession?: (sessionId: string) => void;
  onViewChange?: (view: "chat" | "terminal" | "whiteboard", sessionId?: string) => void;
}
type AgentView = "chat" | "terminal";
function isVideo(attachment: DraftAttachment) {
  return attachment.file
    ? attachment.file.type.startsWith("video/")
    : videoIdPattern.test(attachment.id ?? "");
}
type SendProgress =
  | { kind: "uploading"; media: "image" | "video"; position: number; total: number }
  | { kind: "sending" };
type OutgoingDraft = {
  text: string;
  attachments: Array<DraftAttachment>;
  target: Target;
  board?: BoardSelection;
  annotationIds?: Array<string>;
};
// An upload failure happens before any prompt request, so an explicit retry is safe.
class AttachmentUploadError extends Error {}

function submissionId() {
  // getRandomValues also works on the dashboard's non-HTTPS private IP origin.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
const showThinkingStorageKey = "fernblick.showThinking";
function initialShowThinking() {
  try {
    return window.localStorage.getItem(showThinkingStorageKey) !== "false";
  } catch {
    return true;
  }
}
const keyControls: Array<{ key: KeyName; label: string }> = [
  { key: "esc", label: "Esc" },
  { key: "ctrl+c", label: "Ctrl+C" },
  { key: "up", label: "↑" },
  { key: "down", label: "↓" },
  { key: "enter", label: "Enter" },
];

export function AgentConsole(props: AgentConsoleProps) {
  const { agent, onBack } = props;
  // Native chat is a Pi-only protocol. Other CLIs remain usable as terminals,
  // including when Herdr detects an agent started inside an ordinary shell tab.
  if (agent.agent !== "pi") {
    return (
      <ShellConsole
        tab={{
          label: getAgentTabLabel(agent),
          pane_id: agent.pane_id,
          tab_id: agent.tab_id,
          workspace_id: agent.workspace_id,
          workspace_label: agent.workspace_label,
          revision: agent.revision,
        }}
        agent={agent}
        composer={props.composer}
        onBack={onBack}
      />
    );
  }
  return <PiAgentConsole {...props} />;
}

function PiAgentConsole({
  agent,
  onBack,
  expectedSessionId: requestedSessionId,
  suspended = false,
  routeView,
  onSession,
  onViewChange,
  composer,
}: AgentConsoleProps) {
  const target = getAgentTarget(agent);
  const [attachmentPreview, setAttachmentPreview] = useState<string | null>(null);
  const [attachmentError, setAttachmentError] = useState("");
  const [treeTarget, setTreeTarget] = useState<Target | null>(null);
  const [branchPoint, setBranchPoint] = useState<{ identity: Target; message: ChatMessage } | null>(
    null,
  );
  const [boardTarget, setBoardTarget] = useState<Target | null>(null);
  const chatRoot = useRef<HTMLElement>(null);
  const restoreBoardFocus = useRef(false);
  useEffect(() => {
    if (!boardTarget && restoreBoardFocus.current) {
      restoreBoardFocus.current = false;
      chatRoot.current
        ?.querySelector<HTMLButtonElement>('[data-ui="open-whiteboard"]')
        ?.focus({ preventScroll: true });
    }
  }, [boardTarget]);
  const [retiredBoardSession, setRetiredBoardSession] = useState<{ sessionId: string } | null>(
    null,
  );
  const [boardLink, setBoardLink] = useState(() =>
    typeof window === "undefined" ? null : readWhiteboardLink(window.location?.search ?? ""),
  );
  const [boardLinkError, setBoardLinkError] = useState("");
  const [openFilesKey, setOpenFilesKey] = useState<string | null>(null);
  const [chatImageOpen, setChatImageOpen] = useState(false);
  // A pane route still belongs to the first live conversation it observed.
  // Persistence promotion changes the URL, not that identity. Replacements must
  // not inherit its board or silently receive its unsent message.
  const [pinnedSession, setPinnedSession] = useState<string>();
  const expectedSessionId = requestedSessionId ?? pinnedSession;
  const [openedBoard, setOpenedBoard] = useState<string | null>(null);
  const [localView, setLocalView] = useState<AgentView>("chat");
  const view = routeView ? (routeView === "terminal" ? "terminal" : "chat") : localView;
  function setView(next: AgentView) {
    if (onViewChange) {
      onViewChange(next, snapshot?.identity.sessionId);
    } else {
      setLocalView(next);
    }
  }
  const [showThinking, setShowThinking] = useState(initialShowThinking);
  const outputRef = useRef<HTMLElement>(null);
  const live = useLiveChat(
    agent.pane_id,
    !suspended && (view === "chat" || Boolean(expectedSessionId)),
    agent.agent_session?.value,
  );
  if (!pinnedSession && live.snapshot) {
    setPinnedSession(live.snapshot.identity.sessionId);
  }
  const sessionMismatch = Boolean(
    expectedSessionId && live.snapshot && live.snapshot.identity.sessionId !== expectedSessionId,
  );
  const snapshot = sessionMismatch ? undefined : live.snapshot;
  const chatDraft = useChatDraft(
    expectedSessionId ?? snapshot?.identity.sessionId ?? agent.pi_session_id,
    composer?.text ?? "",
  );
  const { draft: editor, text: prompt, attachments, sending } = chatDraft;
  const attachmentPreviewIndex = attachments.findIndex(
    (image) => image.previewUrl === attachmentPreview,
  );
  const reportSession = useEffectEvent((id: string) => onSession?.(id));
  const liveSessionId = snapshot?.identity.sessionId;
  useEffect(() => {
    if (liveSessionId) {
      reportSession(liveSessionId);
    }
  }, [liveSessionId]);
  const [boardRoute, setBoardRoute] = useState<{
    routeView: typeof routeView;
    snapshot: typeof snapshot;
    boardTarget: typeof boardTarget;
    onViewChange: typeof onViewChange;
  } | null>(null);
  if (
    boardRoute?.routeView !== routeView ||
    boardRoute?.snapshot !== snapshot ||
    boardRoute?.boardTarget !== boardTarget ||
    boardRoute?.onViewChange !== onViewChange ||
    boardRoute === null
  ) {
    setBoardRoute({ routeView, snapshot, boardTarget, onViewChange });
    if (onViewChange) {
      if (
        routeView === "whiteboard" &&
        snapshot &&
        !boardTarget &&
        openedBoard !== snapshot.identity.sessionId
      ) {
        setOpenedBoard(snapshot.identity.sessionId);
        setBoardTarget(targetOf(snapshot));
      } else if (routeView !== "whiteboard") {
        setOpenedBoard(null);
        if (boardTarget) {
          setBoardTarget(null);
        }
      }
    }
  }
  const reportRetiredBoard = useEffectEvent((id: string) => onViewChange?.("chat", id));
  useEffect(() => {
    if (retiredBoardSession) {
      reportRetiredBoard(retiredBoardSession.sessionId);
    }
  }, [retiredBoardSession]);
  const [consumedBoardLink, setConsumedBoardLink] = useState<typeof boardLink>(null);
  if (boardLink && boardLink.pane === agent.pane_id && snapshot) {
    // Resolve ownership before committing a board child. URL cleanup is external
    // synchronization and belongs to the effect, not this render adjustment.
    setConsumedBoardLink(boardLink);

    setBoardLink(null);
    if (boardLink.session !== snapshot.identity.sessionId) {
      setBoardLinkError("This whiteboard link belongs to a different Pi conversation.");
    } else {
      setBoardTarget(targetOf(snapshot));
    }
  }
  useEffect(() => {
    if (consumedBoardLink) {
      consumeWhiteboardLink();
    }
  }, [consumedBoardLink]);
  const compact = useConversationCompaction(
    agent.pane_id,
    snapshot,
    Boolean(snapshot && !live.error),
  );
  const [sendProgress, setSendProgress] = useState<SendProgress | null>(null);
  const [sendErrorDismissed, setSendErrorDismissed] = useState(false);
  const [followRequest, setFollowRequest] = useState(0);
  const [lastSnapshot, setLastSnapshot] = useState(snapshot);
  if (snapshot && snapshot !== lastSnapshot) {
    setLastSnapshot(snapshot);
  }
  // An unavailable frame doesn't change the board's owner. Only reuse the last
  // frame for display, never to authorize a command.
  const transcript =
    snapshot ??
    (boardTarget && lastSnapshot && matchesTarget(lastSnapshot, boardTarget)
      ? lastSnapshot
      : undefined);
  const liveContext = useRef({ snapshot, lastSnapshot, boardTarget, error: live.error });
  useLayoutEffect(() => {
    liveContext.current = { snapshot, lastSnapshot, boardTarget, error: live.error };
  });
  const branch = useMutation({
    mutationFn: (point: { identity: Target; message: ChatMessage }) =>
      navigateAgentTree(agent.pane_id, point.identity, point.message.id),
    retry: false,
    onSuccess: (result) => {
      // Navigation can publish a new epoch before its HTTP response. Keep the
      // mutation here, not in the dialog that the snapshot may already close.
      const latest = liveContext.current.lastSnapshot;
      if (
        !latest ||
        latest.identity.runtime !== result.target.runtime ||
        latest.identity.sessionId !== result.target.sessionId
      ) {
        return;
      }
      if (result.prompt) {
        restorePrompt(result.prompt.text, result.prompt.attachments);
      }
      setBranchPoint(null);
    },
  });
  if (branchPoint && (!snapshot || !matchesTarget(snapshot, branchPoint.identity))) {
    setBranchPoint(null);
  }
  const initializing = view === "chat" && !snapshot && !live.error;
  const starting = initializing && !agent.agent_session;
  // Discard a captured tree target before rendering commands for a replacement session.
  if (treeTarget && (!snapshot || !matchesTarget(snapshot, treeTarget))) {
    setTreeTarget(null);
  }
  if (boardTarget && snapshot && !matchesTarget(snapshot, boardTarget)) {
    // Missing live state pauses sending; only a confirmed identity change closes
    // the board. Unmount then aborts in-flight work and retains the old draft.
    setBoardTarget(null);
    if (routeView === "whiteboard" && snapshot.identity.sessionId === boardTarget.sessionId) {
      setRetiredBoardSession({ sessionId: boardTarget.sessionId });
    }
  }
  const send = useMutation({
    mutationFn: async (draft: OutgoingDraft & { owner: ChatDraft }) => {
      const ids: Array<string> = [];
      for (const [index, attachment] of draft.attachments.entries()) {
        if (attachment.id) {
          ids.push(attachment.id);
        } else if (attachment.file) {
          let id = draft.owner.uploadedIds.get(attachment.file);
          if (!id) {
            setSendProgress({
              kind: "uploading",
              media: isVideo(attachment) ? "video" : "image",
              position: index + 1,
              total: draft.attachments.length,
            });
            try {
              id = (await uploadAttachment(attachment.file)).id;
            } catch (error) {
              throw new AttachmentUploadError(
                `${isVideo(attachment) ? "Video" : "Image"} upload failed. Your message wasn’t sent.`,
                {
                  cause: error,
                },
              );
            }
            draft.owner.uploadedIds.set(attachment.file, id);
          }
          ids.push(id);
        }
      }
      setSendProgress({ kind: "sending" });
      if (draft.board) {
        const current = liveContext.current;
        if (
          !current.boardTarget ||
          !current.snapshot ||
          !matchesTarget(current.snapshot, draft.target) ||
          current.error ||
          current.snapshot.busy ||
          current.snapshot.sendPending
        ) {
          throw new Error("The agent or board is no longer available. Your message wasn’t sent.");
        }
        return boardApi.prompt(agent.pane_id, {
          target: draft.target,
          ...draft.board,
          text: draft.text,
          attachments: ids,
          requestId: submissionId(),
        });
      }
      return chatCommand(agent.pane_id, draft.target, "prompt", draft.text, ids, submissionId());
    },
    onSuccess: (_ack, draft) => {
      const latest = liveContext.current.lastSnapshot;
      if (draft.annotationIds) {
        // The ACK belongs to the submitted draft, even if its console was replaced.
        draft.owner.removeAnnotations(draft.annotationIds);
        if (editor === draft.owner && (!latest || matchesTarget(latest, draft.target))) {
          annotations.announceForwarded();
        }
        resetSend();
        return;
      }
      if (latest && !matchesTarget(latest, draft.target)) {
        resetSend();
        return;
      }
      draft.owner.acknowledge(draft.text, draft.attachments);
      setAttachmentPreview((current) =>
        draft.attachments.some((image) => image.previewUrl === current) ? null : current,
      );
      setAttachmentError("");
      resetSend();
    },
    onSettled: (_result, _error, draft) => {
      draft.owner.endSend();
      setSendProgress(null);
    },
    gcTime: 0,
    retry: false,
    // ACK confirms forwarding only. No Pi receipt, hidden backup, or automatic retry.
  });
  const resetSend = send.reset;
  const composerSending = sending || send.isPending;
  const annotations = useChatAnnotations(
    chatDraft,
    snapshot,
    view === "chat" && !treeTarget && !branchPoint && !chatImageOpen && attachmentPreviewIndex < 0,
    outputRef,
    composerSending,
  );
  const stop = useMutation({
    mutationFn: () => {
      if (!snapshot) {
        throw new Error("Live chat unavailable");
      }
      return chatCommand(agent.pane_id, targetOf(snapshot), "stop");
    },
    retry: false,
  });
  const resetStop = stop.reset;
  useEffect(() => {
    // Stop feedback belongs to this busy interval and live target only. Reset
    // also detaches late ACKs so they cannot leak into a subsequent run.
    resetStop();
  }, [
    snapshot?.busy,
    snapshot?.identity.runtime,
    snapshot?.identity.sessionId,
    snapshot?.epoch,
    resetStop,
  ]);
  const keyMutation = useMutation({
    mutationFn: (key: KeyName) => sendAgentKey(target, key),
    retry: false,
  });
  // Local progress describes work we are awaiting; Pi's handoff guard is not a receipt.
  const sendNotice = composerSending
    ? sendProgress?.kind === "uploading"
      ? `Uploading ${sendProgress.media} ${sendProgress.position} of ${sendProgress.total}…`
      : "Sending message…"
    : snapshot?.sendPending && !snapshot.busy && !live.error && !send.isError
      ? "Waiting for agent activity…"
      : "";
  const canForward = Boolean(
    snapshot &&
    snapshot.version === 2 &&
    !live.error &&
    !snapshot.busy &&
    !snapshot.sendPending &&
    !composerSending &&
    !compact.pending &&
    !branch.isPending &&
    !branchPoint,
  );
  const canSend =
    canForward &&
    !annotations.editor &&
    (!prompt.trimStart().startsWith("/skill:") || Boolean(snapshot?.capabilities?.skills)) &&
    Boolean(prompt.trim() || attachments.length);
  const canSendAnnotations =
    canForward && annotations.entries.length > 0 && !annotations.stale && !annotations.editor;
  function sendAnnotations(board?: BoardChat) {
    if (!canSendAnnotations || !annotations.owner || compact.locked()) {
      return;
    }
    sendDraft(
      {
        text: annotationPrompt(annotations.entries),
        attachments: [],
        target: annotations.owner,
        annotationIds: annotations.entries.map((entry) => entry.id),
      },
      board,
    );
  }
  function restorePrompt(text: string, ids: Array<string>) {
    editor.setText(text);
    editor.replaceAttachments(ids.map((id) => ({ id, previewUrl: `/api/uploads/${id}` })));
    send.reset();
    setAttachmentPreview(null);
    setAttachmentError("");
  }
  function selectAttachments(selected: Array<File>) {
    if (!selected.length) {
      return;
    }
    if (send.isError) {
      send.reset();
    }
    const valid = selected.filter(
      (file) =>
        file.size > 0 &&
        (Object.hasOwn(videoTypes, file.type)
          ? file.size <= MAX_VIDEO_BYTES
          : ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(file.type) &&
            file.size <= MAX_IMAGE_BYTES),
    );
    setAttachmentError(
      valid.length !== selected.length || selected.length + attachments.length > MAX_ATTACHMENTS
        ? `Choose up to ${MAX_ATTACHMENTS} PNG, JPEG, GIF or WebP images (10 MiB each) or MP4, MOV or WebM videos (50 MiB each).`
        : "",
    );
    editor.addFiles(valid.slice(0, MAX_ATTACHMENTS - attachments.length));
  }
  function changePrompt(text: string) {
    if (send.isError) {
      send.reset();
    }
    editor.setText(text);
  }
  function sendDraft(draft: OutgoingDraft, board?: BoardChat) {
    if (board) {
      board.withSavedBoard((selection) => {
        // The asynchronous canvas save cannot authorize a different conversation.
        const current = liveContext.current;
        if (
          current.boardTarget !== boardTarget ||
          !current.snapshot ||
          !matchesTarget(current.snapshot, draft.target) ||
          current.error ||
          current.snapshot.busy ||
          current.snapshot.sendPending ||
          !current.snapshot.capabilities?.boards
        ) {
          return;
        }
        forwardDraft({ ...draft, board: selection });
      });
    } else {
      forwardDraft(draft);
    }
  }
  function forwardDraft(draft: OutgoingDraft) {
    // React's pending state may not have rendered before a second tap/shortcut.
    if (compact.locked() || !editor.beginSend()) {
      return;
    }
    setSendErrorDismissed(false);
    setFollowRequest((request) => request + 1);
    setSendProgress({ kind: "sending" });
    send.mutate({ ...draft, owner: editor });
  }
  function submit(event: FormEvent<HTMLFormElement>, board?: BoardChat) {
    event.preventDefault();
    if (canSend && snapshot) {
      sendDraft({ text: prompt, attachments: [...attachments], target: targetOf(snapshot) }, board);
    }
  }
  const filesKey =
    view === "chat" &&
    snapshot?.version === 2 &&
    !live.error &&
    snapshot.status.cwd.startsWith("/") &&
    snapshot.status.cwd !== "/"
      ? JSON.stringify([agent.pane_id, targetOf(snapshot), snapshot.status.cwd])
      : null;
  const filesOpen = filesKey !== null && filesKey === openFilesKey;
  if (suspended) {
    return null;
  }
  if (sessionMismatch || (expectedSessionId && view === "terminal" && (!snapshot || live.error))) {
    return (
      <main className={consoleStyles["console"]} id="main-content">
        <button type="button" onClick={onBack}>
          Back to overview
        </button>
        <p role="status">
          {sessionMismatch
            ? "This pane is now running a different conversation."
            : live.error || "Checking conversation…"}
        </p>
      </main>
    );
  }
  const editTab = (
    <CloseTabButton
      paneId={agent.pane_id}
      agentRunning
      agentName={agent.name}
      agentTarget={target}
      label={getAgentTabLabel(agent)}
      tabId={agent.tab_id}
      onClosed={onBack}
      agentStatus={agent.agent_status}
      showThinking={showThinking}
      onShowThinkingChange={(show) => {
        setShowThinking(show);
        try {
          window.localStorage.setItem(showThinkingStorageKey, String(show));
        } catch {
          /* Optional preference. */
        }
      }}
    />
  );
  function openTerminal() {
    setBoardTarget(null);
    setView("terminal");
  }
  const renderChat = (board?: BoardChat) => (
    <main
      ref={chatRoot}
      className={consoleStyles["console"]}
      data-testid="console"
      id="main-content"
    >
      {!board && (
        <header className={consoleStyles["console-header"]} data-testid="console-header">
          <IconButton label="Back to overview" onClick={onBack}>
            <BackIcon />
          </IconButton>
          <TabKindIcon kind="agent" />
          <div className={consoleStyles["console-header__copy"]}>
            <p>
              {agent.workspace_label ?? agent.workspace_id} · {getAgentLabel(agent)}
            </p>
            <div className={consoleStyles["console-header__title"]}>
              <h2>{getAgentTabLabel(agent)}</h2>
            </div>
          </div>
          {editTab}
          <div className={consoleStyles["view-actions"]}>
            <button
              type="button"
              className={consoleStyles["agent-view-toggle"]}
              aria-label={`Switch to ${view === "chat" ? "Terminal" : "Chat"} view`}
              onClick={() => setView(view === "chat" ? "terminal" : "chat")}
            >
              {view === "chat" ? "Terminal" : "Chat"}
            </button>
          </div>
          <StatusIndicator
            status={initializing ? "unknown" : agent.agent_status}
            label={
              initializing
                ? live.reconnecting
                  ? "Reconnecting"
                  : starting
                    ? "Starting"
                    : "Connecting"
                : getStatusLabel(agent.agent_status)
            }
          />
        </header>
      )}
      {agent.agent_status === "blocked" ? (
        <div className={consoleStyles["attention-banner"]} role="status">
          <strong>Needs your input</strong>
          <span>The agent is waiting for a decision.</span>
        </div>
      ) : null}
      {view === "chat" && snapshot ? (
        <span role="status" className={a11yStyles["sr-only"]}>
          {annotations.notice}
        </span>
      ) : null}
      <section
        className={consoleStyles["output-panel"] + " " + consoleStyles[`output-panel--${view}`]}
        data-testid="output-panel"
        data-view={view}
        aria-label={view === "chat" ? "Agent conversation" : "Terminal output"}
      >
        {view === "terminal" ? (
          <TerminalOutput
            key={JSON.stringify([agent.pane_id, agent.agent_session?.value])}
            queryKey={["agent-output", agent.pane_id, agent.agent_session?.value ?? ""]}
            read={(source, signal) => getAgentOutput(agent.pane_id, source, signal)}
            canLoadHistory={agent.agent_status === "idle" || agent.agent_status === "done"}
          />
        ) : live.error && !transcript ? (
          <div
            className={
              consoleStyles["terminal-state"] + " " + consoleStyles["terminal-state--error"]
            }
            data-testid="terminal-state--error"
            role="alert"
          >
            <StateIcon kind="unavailable" />
            <p>{live.error}</p>
          </div>
        ) : !transcript ? (
          <div
            className={
              consoleStyles["terminal-state"] + " " + consoleStyles["transcript-initializing"]
            }
            role="status"
            aria-busy="true"
          >
            <StateIcon kind="loading" spinning />
            <p>
              {live.reconnecting
                ? "Reconnecting to Pi…"
                : starting
                  ? "Starting Pi…"
                  : "Connecting to Pi live chat…"}
            </p>
          </div>
        ) : (
          <ChatTranscript
            key={JSON.stringify(targetOf(transcript))}
            messages={transcript.messages}
            cwd={transcript.status.cwd}
            truncated={transcript.truncated}
            showThinking={showThinking}
            transcriptRef={outputRef}
            annotations={annotations.stale ? [] : annotations.entries}
            interacting={annotations.interacting}
            followRequest={followRequest}
            onAnnotationEdit={
              annotations.canBegin
                ? (id, anchor) => {
                    const entry = annotations.entries.find((value) => value.id === id);
                    if (entry) {
                      annotations.edit(entry, anchor);
                    }
                  }
                : undefined
            }
            onImageOpenChange={setChatImageOpen}
            onBranch={
              snapshot?.version === 2
                ? (message) => {
                    branch.reset();
                    setBranchPoint({ identity: targetOf(snapshot), message });
                  }
                : undefined
            }
            branchDisabled={
              !canForward ||
              Boolean(board?.preparing) ||
              Boolean(annotations.editor) ||
              stop.isPending
            }
            before={
              <>
                {live.error ? <StateNotice kind="unavailable">{live.error}</StateNotice> : null}
                {snapshot && snapshot.version !== 2 ? (
                  <StateNotice kind="info">
                    Run /reload in Pi to update the chat connection.
                  </StateNotice>
                ) : null}
              </>
            }
            after={
              <>
                {snapshot?.busy || sendNotice ? (
                  <div
                    className={consoleStyles["chat-working"]}
                    data-testid="chat-activity"
                    role="status"
                    aria-atomic="true"
                  >
                    <StatusIndicator
                      status={snapshot?.busy ? "working" : "unknown"}
                      label={
                        snapshot?.busy
                          ? snapshot.compacting
                            ? "Compacting…"
                            : "Working"
                          : sendNotice
                      }
                    />
                    {snapshot?.busy ? (
                      <>
                        <button
                          type="button"
                          disabled={stop.isPending || Boolean(live.error) || compact.pending}
                          onClick={() => stop.mutate()}
                        >
                          {stop.isPending ? "Requesting stop…" : "Stop"}
                        </button>
                        {stop.isSuccess ? <span>Abort invoked; waiting for Pi events.</span> : null}
                      </>
                    ) : null}
                  </div>
                ) : null}
              </>
            }
          />
        )}
      </section>
      {view === "chat" ? (
        <AnnotationTray
          annotations={annotations}
          canSend={canSendAnnotations && !board?.disabled}
          canAdd={!live.error && annotations.canAddGeneral}
          sending={composerSending && Boolean(send.variables?.annotationIds)}
          locked={composerSending || Boolean(board?.preparing)}
          blockedReason={
            live.error
              ? "Reconnect to Pi before sending comments."
              : !snapshot || snapshot.version !== 2
                ? "An up-to-date Pi connection is required to send comments."
                : snapshot.busy || snapshot.sendPending
                  ? "You can keep annotating. Send when the agent is idle."
                  : annotations.editor
                    ? "Save or cancel the open comment before sending."
                    : ""
          }
          sendError={send.isError && send.variables?.annotationIds ? send.error.message : undefined}
          onSend={() => sendAnnotations(board)}
        />
      ) : null}
      {view === "terminal" ? (
        <div className={consoleStyles["key-controls"]} aria-label="Terminal controls">
          {keyControls.map((control) => (
            <button
              type="button"
              key={control.key}
              disabled={keyMutation.isPending}
              onClick={() => keyMutation.mutate(control.key)}
            >
              {control.label}
            </button>
          ))}
          {keyMutation.isError ? (
            <StateNotice kind="unavailable" role="alert">
              {keyMutation.error.message}
            </StateNotice>
          ) : null}
        </div>
      ) : (
        <div className={consoleStyles["composer-dock"]}>
          <form
            className={consoleStyles["prompt-composer"]}
            onSubmit={(event) => submit(event, board)}
          >
            <div
              className={consoleStyles["prompt-composer__surface"]}
              data-ui="prompt-composer-surface"
              aria-busy={composerSending}
            >
              {attachments.length ? (
                <div className={consoleStyles["prompt-attachments"]} aria-label="Attachments">
                  {attachments.map((attachment, i) => (
                    <div className={consoleStyles["prompt-attachment"]} key={attachment.previewUrl}>
                      <button
                        type="button"
                        className={consoleStyles["prompt-attachment__preview"]}
                        aria-label={`Preview ${isVideo(attachment) ? "video" : "image"} ${i + 1}`}
                        disabled={composerSending}
                        onClick={() => setAttachmentPreview(attachment.previewUrl)}
                      >
                        {isVideo(attachment) ? (
                          <VideoThumbnail url={attachment.previewUrl} />
                        ) : (
                          <img
                            src={attachment.previewUrl}
                            alt={attachment.file?.name ?? "Restored image attachment"}
                          />
                        )}
                      </button>
                      <button
                        type="button"
                        className={consoleStyles["prompt-attachment__remove"]}
                        disabled={composerSending}
                        aria-label={`Remove ${isVideo(attachment) ? "video" : "image"} ${i + 1}`}
                        onClick={() => {
                          if (send.isError) {
                            send.reset();
                          }
                          if (attachmentPreview === attachment.previewUrl) {
                            setAttachmentPreview(null);
                          }
                          editor.remove(attachment);
                        }}
                      >
                        <CloseIcon />
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}
              <ConversationCompaction
                settings={{
                  pane: agent.pane_id,
                  target: snapshot ? targetOf(snapshot) : undefined,
                  connected: Boolean(snapshot && !live.error),
                  enabled: canForward && !stop.isPending && !annotations.editor && !compact.pending,
                  modelsSupported: Boolean(snapshot?.capabilities?.models),
                  thinkingSupported: Boolean(snapshot?.capabilities?.thinking),
                  defaultsSupported: Boolean(snapshot?.capabilities?.defaults),
                  model: snapshot?.status.model,
                  provider: snapshot?.status.provider,
                  thinkingLevel: snapshot?.status.thinkingLevel,
                }}
                canOpenTree={Boolean(
                  snapshot && !live.error && !annotations.editor && !compact.pending,
                )}
                onOpenTree={() => snapshot && setTreeTarget(targetOf(snapshot))}
                target={snapshot ? targetOf(snapshot) : undefined}
                connected={Boolean(snapshot && !live.error)}
                locked={composerSending || Boolean(board?.preparing)}
                supported={!snapshot || Boolean(snapshot.capabilities?.compact)}
                enabled={
                  canForward &&
                  Boolean(snapshot?.capabilities?.compact) &&
                  !stop.isPending &&
                  !treeTarget &&
                  !annotations.editor
                }
                pending={compact.pending}
                notice={compact.notice}
                onCompact={(expected) => {
                  if (
                    canForward &&
                    !editor.snapshot().sending &&
                    !stop.isPending &&
                    !treeTarget &&
                    !annotations.editor
                  ) {
                    void compact.start(expected);
                  }
                }}
              >
                {(action) => (
                  <SkillComposer
                    pane={agent.pane_id}
                    target={snapshot ? targetOf(snapshot) : undefined}
                    available={Boolean(snapshot?.capabilities?.skills)}
                    connected={Boolean(snapshot && !live.error)}
                    prompt={prompt}
                    inputRef={composer?.inputRef}
                    onChange={changePrompt}
                    label={getAgentTabLabel(agent)}
                    sending={composerSending || Boolean(board?.preparing)}
                    canSend={canSend && !board?.disabled}
                    canAttach={attachments.length < MAX_ATTACHMENTS}
                    onAttachFiles={selectAttachments}
                    canOpenBoard={Boolean(
                      snapshot?.version === 2 &&
                      !live.error &&
                      !annotations.editor &&
                      !compact.pending,
                    )}
                    onOpenBoard={
                      board
                        ? undefined
                        : () => {
                            if (!snapshot) {
                              return;
                            }
                            if (onViewChange) {
                              onViewChange("whiteboard", snapshot.identity.sessionId);
                            } else {
                              setBoardTarget(targetOf(snapshot));
                            }
                          }
                    }
                    files={
                      filesKey
                        ? {
                            expanded: filesOpen,
                            controls: filesOpen ? "agent-files" : undefined,
                            onToggle: () => setOpenFilesKey(filesOpen ? null : filesKey),
                          }
                        : undefined
                    }
                    conversationAction={action}
                  />
                )}
              </ConversationCompaction>
            </div>
            {attachmentError ? (
              <StateNotice kind="info" role="alert">
                {attachmentError}
              </StateNotice>
            ) : null}
            {stop.isError ? (
              <StateNotice kind="unavailable" role="alert">
                {stop.error.message}
              </StateNotice>
            ) : null}
          </form>
          {send.isError && !sendErrorDismissed && !send.variables?.annotationIds ? (
            <Snackbar
              message={
                send.error instanceof AttachmentUploadError
                  ? send.error.message
                  : "Couldn’t confirm your message was sent."
              }
              description={
                send.error instanceof AttachmentUploadError
                  ? "Your draft and attachments are still here."
                  : send.variables?.board
                    ? `${send.error.message} Your draft is still here.`
                    : "Your draft is still here. Check the terminal before sending again."
              }
              role="alert"
              duration={null}
              placement="anchored"
              onDismiss={() => setSendErrorDismissed(true)}
              action={
                send.error instanceof AttachmentUploadError
                  ? {
                      label: "Try again",
                      disabled:
                        !canSend ||
                        board?.disabled ||
                        !snapshot ||
                        !send.variables ||
                        !matchesTarget(snapshot, send.variables.target),
                      onClick: () => {
                        if (
                          canSend &&
                          snapshot &&
                          send.variables &&
                          matchesTarget(snapshot, send.variables.target)
                        ) {
                          sendDraft(
                            {
                              text: prompt,
                              attachments: [...attachments],
                              target: targetOf(snapshot),
                            },
                            board,
                          );
                        }
                      },
                    }
                  : {
                      label: "Open terminal",
                      onClick: () => {
                        setSendErrorDismissed(true);
                        if (board) {
                          board.leave(openTerminal);
                        } else {
                          openTerminal();
                        }
                      },
                    }
              }
            />
          ) : null}
        </div>
      )}
      {view === "chat" && snapshot && !live.error ? (
        <PiSessionStatus status={snapshot.status} />
      ) : null}
      {annotations.selection ? (
        <AnnotationSelectionAction
          container={board?.overlayContainer}
          annotations={annotations}
          selection={annotations.selection}
        />
      ) : null}
      {view === "chat" && annotations.editor ? (
        <AnnotationPopover
          container={board?.overlayContainer}
          annotations={annotations}
          editor={annotations.editor}
        />
      ) : null}
      {view === "chat" && !treeTarget && attachmentPreviewIndex >= 0 ? (
        <ImageLightbox
          images={attachments.map((image) => ({
            url: image.previewUrl,
            video: isVideo(image),
            alt: image.file?.name ?? "Restored image attachment",
          }))}
          index={attachmentPreviewIndex}
          onIndexChange={(index) => setAttachmentPreview(attachments[index].previewUrl)}
          onClose={() => setAttachmentPreview(null)}
        />
      ) : null}
      {branchPoint ? (
        <MessageBranchDialog
          message={branchPoint.message}
          pending={branch.isPending}
          disabled={
            Boolean(live.error) ||
            !snapshot ||
            snapshot.busy ||
            snapshot.sendPending ||
            compact.pending ||
            composerSending
          }
          error={branch.isError ? branch.error.message : undefined}
          replacesDraft={Boolean(prompt || attachments.length)}
          onClose={() => setBranchPoint(null)}
          onConfirm={() => {
            if (!branch.isPending) {
              branch.mutate(branchPoint);
            }
          }}
        />
      ) : null}
      {treeTarget ? (
        <ConversationTreeDialog
          open
          target={agent.pane_id}
          identity={treeTarget}
          busy={
            !snapshot ||
            Boolean(live.error) ||
            snapshot.busy ||
            snapshot.sendPending ||
            compact.pending ||
            composerSending
          }
          onClose={() => setTreeTarget(null)}
          onRestorePrompt={restorePrompt}
        />
      ) : null}
      {boardLinkError ? (
        <Snackbar message={boardLinkError} onDismiss={() => setBoardLinkError("")} />
      ) : null}
    </main>
  );
  const renderWorkbench = (board?: BoardChat) => (
    <div
      className={consoleStyles.split}
      data-embedded={board ? true : undefined}
      data-files-open={filesOpen || undefined}
    >
      {renderChat(board)}
      {filesKey && snapshot && (
        <AgentFiles
          key={filesKey}
          pane={agent.pane_id}
          target={targetOf(snapshot)}
          cwd={snapshot.status.cwd}
          canComment={annotations.canBegin}
          onComment={annotations.begin}
          pending={annotations.entries.length}
          open={filesOpen}
          onClose={() => {
            setOpenFilesKey(null);
            requestAnimationFrame(() =>
              chatRoot.current?.querySelector<HTMLButtonElement>('[data-ui="open-files"]')?.focus(),
            );
          }}
        />
      )}
    </div>
  );
  return boardTarget ? (
    <Whiteboard
      key={boardTarget.sessionId}
      pane={agent.pane_id}
      agentName={getAgentLabel(agent)}
      agentContext={[
        agent.workspace_label ?? agent.workspace_id,
        getAgentTabLabel(agent) !== getAgentLabel(agent) ? getAgentTabLabel(agent) : null,
      ]
        .filter(Boolean)
        .join(" · ")}
      target={boardTarget}
      agentState={
        !snapshot || live.error
          ? "disconnected"
          : snapshot.version !== 2
            ? "unsupported"
            : snapshot.sendPending || composerSending || compact.pending
              ? "waiting"
              : snapshot.busy
                ? "working"
                : "ready"
      }
      structured={Boolean(snapshot?.capabilities?.boards)}
      chatActions={editTab}
      renderConversation={renderWorkbench}
      onClose={() => {
        restoreBoardFocus.current = true;
        if (onViewChange) {
          onViewChange("chat", boardTarget.sessionId);
        } else {
          setBoardTarget(null);
        }
      }}
    />
  ) : (
    renderWorkbench()
  );
}

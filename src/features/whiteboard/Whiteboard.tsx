import { isDomNode, isHtmlElement } from "../../shared/lib/dom";
import {
  Component,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import type { BoardTarget, BoardTab } from "../../../packages/pi-live-chat/boardProtocol";
import { BoardController } from "./BoardController";
import { BoardTabs } from "./BoardTabs";
import { BoardExport } from "./BoardExport";
import { downloadScene } from "./scene";
import type { EditorHandle } from "./editorTypes";
import { ConversationDock } from "./ConversationDock";
import { ScoutLogo } from "../../shared/ui/ScoutLogo";
import styles from "./Whiteboard.module.css";

const ActiveEditor = lazy(() => import("../flow/FlowBoardEditor"));
class EditorBoundary extends Component<
  { children: ReactNode; onError: () => void },
  { error: boolean }
> {
  componentDidCatch() {
    this.props.onError();
  }
  state = { error: false };
  static getDerivedStateFromError() {
    return { error: true };
  }
  render() {
    return this.state.error ? (
      <p className={styles.notice} role="alert">
        The drawing editor could not load. Your saved drawing is retained. Close and reopen to try
        again.
      </p>
    ) : (
      this.props.children
    );
  }
}
export interface BoardSelection {
  boardId: string;
  revision: number;
}
export interface BoardChat {
  overlayContainer?: HTMLElement | null;
  disabled: boolean;
  preparing: boolean;
  withSavedBoard: (forward: (board: BoardSelection) => void) => void;
  leave: (next: () => void) => void;
}
export interface WhiteboardProps {
  pane: string;
  agentName: string;
  agentContext?: string;
  target: BoardTarget;
  agentState: "ready" | "waiting" | "working" | "disconnected" | "unsupported";
  structured: boolean;
  renderConversation: (board: BoardChat) => ReactNode;
  chatActions?: ReactNode;
  onClose: () => void;
}
export function Whiteboard(props: WhiteboardProps) {
  return <WhiteboardOwner key={JSON.stringify([props.pane, props.target])} {...props} />;
}
function WhiteboardOwner(props: WhiteboardProps) {
  const { pane, target } = props;
  const [selected, select] = useState<string | undefined>(() => {
    return new URLSearchParams(window.location?.search).get("boardId") ?? undefined;
  });
  const [controller, setController] = useState<BoardController | null>(null);
  useEffect(() => {
    const owner = new BoardController(pane, target, undefined, undefined, selected);
    // Each effect lifetime needs a fresh owner, including StrictMode replay.
    // oxlint-disable-next-line react/set-state-in-effect
    setController(owner);
    void owner.start();
    return () => owner.dispose();
  }, [pane, target, selected]);
  return controller ? (
    <WhiteboardSession
      key={JSON.stringify(controller.target)}
      {...props}
      controller={controller}
      select={(id) => {
        // Keep reload/copy-link local to this browser. Never broadcast selection.
        if (window.location?.pathname.endsWith("/whiteboard")) {
          const url = new URL(window.location.href);
          if (id) {
            url.searchParams.set("boardId", id);
          } else {
            url.searchParams.delete("boardId");
          }
          window.history.replaceState(window.history.state, "", url);
        }
        select(id);
      }}
    />
  ) : null;
}
function WhiteboardSession({
  agentName,
  agentContext,
  agentState,
  structured,
  renderConversation,
  chatActions,
  onClose,
  controller,
  select,
}: WhiteboardProps & { controller: BoardController; select: (id?: string) => void }) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const available = agentState === "ready";
  const dialog = useRef<HTMLDialogElement>(null);
  const active = useRef(false);
  const [overlayContainer, setOverlayContainer] = useState<HTMLDivElement | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [editorError, setEditorError] = useState("");
  const [editorFailed, setEditorFailed] = useState(false);
  const current = useRef({ available, structured, controller, editorError });
  useLayoutEffect(() => {
    current.current = { available, structured, controller, editorError };
  });
  const [leave, setLeave] = useState(false);
  const [downloadAnchor, setDownloadAnchor] = useState<HTMLElement | null>(null);
  const closeDownloads = useCallback(() => setDownloadAnchor(null), []);
  const [ready, setReady] = useState(false);
  const [headerActions, setHeaderActions] = useState<HTMLDivElement | null>(null);
  const onEditorReady = useCallback((handle: EditorHandle | null) => {
    setReady(Boolean(handle));
  }, []);
  const [lastTabs, setLastTabs] = useState<Array<BoardTab>>([]);
  const tabs = state.tabs ?? lastTabs;
  if (state.tabs && state.tabs !== lastTabs) {
    setLastTabs(state.tabs);
  }
  useEffect(() => {
    if (state.redirectId !== undefined) {
      select(state.redirectId ?? undefined);
    }
  }, [state.redirectId, select]);
  const selected = controller.selectedId ?? state.board?.id ?? tabs[0]?.id;
  const currentTab = tabs.find((tab) => tab.id === selected);
  const otherActivity =
    agentState === "working" && tabs.find((tab) => tab.agentWorking && tab.id !== selected);
  const [previous, setPrevious] = useState(controller);
  if (previous !== controller) {
    setPrevious(controller);
    setError("");
    setEditorError("");
    setEditorFailed(false);
    setReady(false);
    setLeave(false);
    setDownloadAnchor(null);
  }
  const operation = useRef(false);
  const backButton = useRef<HTMLButtonElement>(null);
  const dismiss = useRef<() => void>(() => {});

  useEffect(() => {
    active.current = true;
    const focused = document.activeElement;
    const modal = dialog.current;
    // Keep the sibling app-update portal actionable while making the app inert.
    // Nested editor/image dialogs retain their own focus and Escape handling.
    const background = modal
      ? Array.from(document.body.children).filter(
          (element): element is HTMLElement =>
            isHtmlElement(element) &&
            element !== modal &&
            !element.matches('[data-ui="app-status"]'),
        )
      : [];
    const previous = background.map((element) => [element, element.inert] as const);
    background.forEach((element) => {
      element.inert = true;
    });
    const keydown = (event: KeyboardEvent) => {
      if (!modal || event.defaultPrevented) {
        return;
      }
      // Native dialogs and popovers own Escape and focus while on the top layer.
      if (document.querySelector("dialog:modal, [popover]:popover-open")) {
        return;
      }
      const appStatus = document.querySelector<HTMLElement>('[data-ui="app-status"]');
      if (
        event.key === "Escape" &&
        !document.querySelector('[data-ui="annotation-popover"], [data-ui="annotation-action"]') &&
        !(isDomNode(event.target) && appStatus?.contains(event.target))
      ) {
        event.preventDefault();
        dismiss.current();
      }
      if (event.key !== "Tab") {
        return;
      }
      // The global notice is a sibling body portal so it stays actionable while
      // the app root is inert. Include it in this modal's normal Tab order, but
      // keep nested editor/image dialogs in control of their own focus.
      const scopes = (appStatus ? [modal, appStatus] : [modal]).sort((left, right) =>
        left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
      );
      const containsFocus = scopes.some((element) => element.contains(document.activeElement));
      const controls = scopes
        .flatMap((element) =>
          Array.from(
            element.querySelectorAll<HTMLElement>(
              "button, a[href], input, textarea, select, [tabindex]:not([tabindex='-1'])",
            ),
          ),
        )
        .filter(
          (element) =>
            !element.matches(":disabled") &&
            !element.closest("[inert]") &&
            element.getClientRects().length > 0,
        );
      const first = controls[0];
      const last = controls.at(-1);
      if (!first) {
        event.preventDefault();
        modal.focus();
      } else if (event.shiftKey && (document.activeElement === first || !containsFocus)) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !containsFocus)) {
        event.preventDefault();
        first.focus();
      }
    };
    if (modal) {
      document.addEventListener("keydown", keydown);
    }
    return () => {
      active.current = false;
      if (modal) {
        document.removeEventListener("keydown", keydown);
      }
      previous.forEach(([element, inert]) => {
        element.inert = inert;
      });
      if (isHtmlElement(focused)) {
        focused.focus();
      }
    };
  }, []);
  useEffect(() => {
    backButton.current?.focus();
  }, []);

  useEffect(() => {
    const viewport = window.visualViewport;
    const element = dialog.current;
    if (!viewport || !element) {
      return;
    }
    // Mobile keyboards can resize only the visual viewport, not CSS dvh.
    const resize = () => {
      element.style.height = `${viewport.height}px`;
      element.style.top = `${viewport.offsetTop}px`;
    };
    resize();
    viewport.addEventListener("resize", resize);
    viewport.addEventListener("scroll", resize);
    return () => {
      viewport.removeEventListener("resize", resize);
      viewport.removeEventListener("scroll", resize);
    };
  }, []);

  function assertTarget() {
    const now = current.current;
    if (!active.current || !now.available || now.controller !== controller) {
      throw new Error(
        "The agent is busy, disconnected, or this session changed. Nothing further was sent.",
      );
    }
    if (!controller.state.connected || controller.state.conflict) {
      throw new Error("Whiteboard is disconnected or has a save conflict.");
    }
  }
  const disconnected = agentState === "disconnected" || (Boolean(state.board) && !state.connected);
  const status =
    error ||
    editorError ||
    state.error ||
    (disconnected ? "Connection lost. Sending is paused." : "");
  const loading = state.loading || Boolean(state.scene && !ready && !editorFailed);
  const saveStatus = loading
    ? ""
    : editorFailed
      ? "Unavailable"
      : state.conflict || editorError
        ? "Unsynced"
        : !state.connected
          ? "Offline"
          : state.saving
            ? "Saving…"
            : state.dirty
              ? "Unsynced"
              : "Saved";
  const warning = Boolean(
    status || state.storageError || disconnected || agentState === "unsupported",
  );

  async function back(next = onClose) {
    if (operation.current) {
      return;
    }
    if (
      editorError &&
      !window.confirm(
        "Some changes cannot be saved. Download your current drawing from the canvas menu first. Leave and discard unsupported changes?",
      )
    ) {
      return;
    }
    operation.current = true;
    setWorking(true);
    try {
      await controller.flush();
      // Persist the instruction as well; a server save alone cannot store it.
      if (state.instruction) {
        await controller.keepLocal();
      }
      if (active.current) {
        next();
      }
    } catch (error_) {
      if (active.current) {
        setError(error_ instanceof Error ? error_.message : "Could not save your drawing");
        setLeave(true);
      }
    } finally {
      operation.current = false;
      if (active.current) {
        setWorking(false);
      }
    }
  }
  async function changeTab(tab?: BoardTab, rename?: { id: string; title: string }) {
    if (operation.current || editorError || (tab && tab.id === selected)) {
      return;
    }
    operation.current = true;
    setWorking(true);
    setError("");
    try {
      await controller.flush();
      if (rename) {
        await controller.renameTab(rename.id, rename.title);
      } else {
        const next = tab ?? (await controller.createTab());
        if (active.current) {
          select(next.id === tabs[0]?.id ? undefined : next.id);
        }
      }
    } catch (error_) {
      if (active.current) {
        setError(error_ instanceof Error ? error_.message : "Could not change whiteboards");
      }
    } finally {
      operation.current = false;
      if (active.current) {
        setWorking(false);
      }
    }
  }
  async function deleteTab(tab: BoardTab) {
    if (
      operation.current ||
      !window.confirm(
        `Permanently delete “${tab.title}” and its saved snapshots? This cannot be undone.${tabs.length === 1 ? " A new blank Overview will take its place." : ""}`,
      )
    ) {
      return;
    }
    operation.current = true;
    setWorking(true);
    setError("");
    try {
      await controller.deleteTab(tab.id);
    } catch (error_) {
      if (active.current && controller.state.redirectId === undefined) {
        setError(error_ instanceof Error ? error_.message : "Could not delete whiteboard");
      }
    } finally {
      operation.current = false;
      if (active.current) {
        setWorking(false);
      }
    }
  }

  const chatDisabled =
    !available ||
    !ready ||
    working ||
    !structured ||
    !state.connected ||
    state.conflict ||
    Boolean(editorError);
  async function withSavedBoard(forward: (board: BoardSelection) => void) {
    if (operation.current || chatDisabled) {
      return;
    }
    operation.current = true;
    setWorking(true);
    setError("");
    try {
      assertTarget();
      await controller.flush();
      assertTarget();
      if (!current.current.structured) {
        throw new Error("Run /reload in Pi to enable board editing.");
      }
      if (current.current.editorError) {
        throw new Error(current.current.editorError);
      }
      const board = controller.state.board;
      if (!board) {
        throw new Error("Board is not ready.");
      }
      // Flush manual drawing first. The agent reads the latest scene/image on
      // demand through the same tools as terminal and ordinary chat requests.
      forward({ boardId: board.id, revision: board.revision });
    } catch (error_) {
      if (active.current) {
        setError(
          `${error_ instanceof Error ? error_.message : "Could not prepare board prompt"} Draft retained. No automatic retry.`,
        );
      }
    } finally {
      operation.current = false;
      if (active.current) {
        setWorking(false);
      }
    }
  }
  useLayoutEffect(() => {
    dismiss.current = () => {
      if (working) {
        return;
      }
      void back();
    };
  });
  return createPortal(
    <dialog
      open
      ref={dialog}
      className={styles.dialog}
      aria-modal="true"
      aria-labelledby="whiteboard-title"
      data-testid="whiteboard"
      tabIndex={-1}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) {
          return;
        }
        event.preventDefault();
        dismiss.current();
      }}
    >
      <div className={styles.layout}>
        <header className={styles.header}>
          <button ref={backButton} type="button" onClick={() => void back()} disabled={working}>
            ← Back
          </button>
          <div className={styles.identity}>
            <h2 id="whiteboard-title">Component whiteboard</h2>
            <span title={[agentName, agentContext].filter(Boolean).join(" · ")}>
              <strong>{agentName}</strong>
              {agentContext ? ` · ${agentContext}` : ""}
            </span>
          </div>
          <div className={styles.actions}>
            <span className={styles["save-status"]} role="status">
              {saveStatus}
            </span>
            <div ref={setHeaderActions} />
          </div>
        </header>
        <div className={styles.workspace} data-testid="whiteboard-workspace">
          <div className={styles.canvas}>
            <BoardTabs
              tabs={tabs}
              selected={selected}
              busy={working || !!editorError || !state.connected}
              agentWorking={agentState === "working"}
              onSelect={(tab) => void changeTab(tab)}
              onCreate={() => void changeTab()}
              onDelete={(tab) => void deleteTab(tab)}
              onRename={(id, title) => void changeTab(undefined, { id, title })}
            />
            <div
              id="board-canvas"
              role="tabpanel"
              aria-label={currentTab?.title ?? "Whiteboard"}
              className={styles["editor-frame"]}
              inert={working || loading || undefined}
              aria-busy={loading}
            >
              {state.scene ? (
                <EditorBoundary
                  key={controller.selectedId ?? "first"}
                  onError={() => setEditorFailed(true)}
                >
                  <Suspense fallback={null}>
                    <ActiveEditor
                      scene={state.scene}
                      generation={state.generation}
                      locked={working || loading}
                      headerActions={headerActions}
                      onChange={(scene) => controller.change(scene)}
                      onError={setEditorError}
                      onInteraction={controller.interaction}
                      onBeforeReplace={() => controller.checkpoint()}
                      onDownload={(anchor) =>
                        setDownloadAnchor((current) => (current === anchor ? null : anchor))
                      }
                      downloadMenuOpen={!!downloadAnchor}
                      onReady={onEditorReady}
                    />
                  </Suspense>
                </EditorBoundary>
              ) : (
                !loading && (
                  <p className={styles.notice} role="alert">
                    Whiteboard unavailable. Reconnect to try again.
                  </p>
                )
              )}
            </div>
            {loading && (
              <div className={styles.loading} role="status">
                <div className={styles.scout} aria-hidden="true">
                  <ScoutLogo animated />
                </div>
                <p>Loading whiteboard</p>
              </div>
            )}
          </div>
          <ConversationDock
            renderConversation={renderConversation}
            board={{
              overlayContainer,
              disabled: chatDisabled,
              preparing: working,
              withSavedBoard: (forward) => void withSavedBoard(forward),
              leave: (next) => void back(next),
            }}
            activity={{
              message: status,
              warning,
              detail: (
                <>
                  {!structured ? <p>Run /reload in Pi to enable board editing.</p> : null}
                  {state.storageError ? <p>{state.storageError}</p> : null}
                </>
              ),
              action: (
                <>
                  {otherActivity && (
                    <button
                      type="button"
                      className={styles.destination}
                      title={otherActivity.title}
                      disabled={working}
                      onClick={() => void changeTab(otherActivity)}
                    >
                      Open {otherActivity.title}
                    </button>
                  )}
                  {chatActions}
                </>
              ),
            }}
            recovery={
              <>
                {state.recovery ? (
                  <button
                    type="button"
                    onClick={() => {
                      if (state.recovery) {
                        downloadScene(state.recovery);
                      }
                    }}
                  >
                    Download previous local drawing
                  </button>
                ) : null}
                {state.conflict || leave ? (
                  <div className={styles.recovery}>
                    {state.scene ? (
                      <button
                        type="button"
                        onClick={() => {
                          if (state.scene) {
                            downloadScene(state.scene);
                          }
                        }}
                      >
                        Download my drawing
                      </button>
                    ) : null}
                    <button
                      type="button"
                      disabled={working}
                      onClick={() => {
                        if (
                          !window.confirm(
                            "Replace your local drawing with the latest server board? Download your drawing first if you want to keep it.",
                          )
                        ) {
                          return;
                        }
                        void controller
                          .loadLatest()
                          .then(() => {
                            setError("");
                            setLeave(false);
                          })
                          .catch((error_: unknown) =>
                            setError(
                              error_ instanceof Error ? error_.message : "Could not load board",
                            ),
                          );
                      }}
                    >
                      Load latest (replace mine)
                    </button>
                    {leave ? (
                      <button
                        type="button"
                        disabled={working}
                        onClick={() => {
                          void controller
                            .keepLocal()
                            .then(onClose)
                            .catch(() =>
                              setError(
                                "Local storage failed. Download your drawing before leaving.",
                              ),
                            );
                        }}
                      >
                        Leave with locally saved draft
                      </button>
                    ) : null}
                  </div>
                ) : null}
                {state.missing && controller.selectedId ? (
                  <button type="button" onClick={() => select(undefined)}>
                    Open first whiteboard
                  </button>
                ) : null}
                {!state.connected && !state.conflict && !state.loading && !state.missing ? (
                  <div className={styles.recovery}>
                    <button type="button" onClick={() => void controller.refresh()}>
                      Reconnect board
                    </button>
                  </div>
                ) : null}
              </>
            }
          />
        </div>
      </div>
      <div ref={setOverlayContainer} />
      {downloadAnchor && state.scene && state.board && (
        <BoardExport
          scene={state.scene}
          anchor={downloadAnchor}
          renderPng={(scene, quality, signal) => controller.exportPng(scene, quality, signal)}
          onInteraction={controller.interaction}
          onClose={closeDownloads}
        />
      )}
    </dialog>,
    document.body,
  );
}

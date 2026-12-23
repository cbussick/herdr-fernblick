import { testText } from "../../shared/lib/testText";
import { readTestProp } from "../../shared/lib/readTestProp";
import type { uploadAttachment, getAgentOutput } from "../../shared/api/apiClient";
import { captureTestEvent, dispatchTestEvent } from "../../shared/lib/dispatchTestEvent";
import { act } from "react";
import type { ComponentProps, ReactNode } from "react";
import { create } from "react-test-renderer";
import type { ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { Agent } from "../../shared/api/contracts";
import type { Snapshot } from "../../../packages/pi-live-chat/protocol";
import { AgentConsole } from "./AgentConsole";
import { AgentFiles } from "./AgentFiles";
import { ChatDraftsProvider } from "./ChatDraftsProvider";
import { PaneConsole } from "./PaneConsole";
import { MessageBranchDialog } from "./MessageBranchDialog";
import { ConversationTreeDialog } from "./ConversationTreeDialog";
import { Whiteboard } from "../whiteboard/Whiteboard";

interface FocusOwner {
  activeElement: unknown;
}
type UploadedImage = Awaited<ReturnType<typeof uploadAttachment>>;
function uploadedImage(id = `${randomUUID()}.png`): UploadedImage {
  return { id, path: `/uploads/${id}`, url: `/uploads/${id}` };
}
interface LiveFixture {
  snapshot?: Snapshot;
  error?: string;
  reconnecting?: boolean;
}
function emptyLiveFixture(): LiveFixture {
  return {};
}
const mocks = vi.hoisted(() => ({
  live: emptyLiveFixture(),
  whiteboard: vi.fn((props: ComponentProps<typeof Whiteboard>) =>
    props.renderConversation({
      disabled: props.agentState !== "ready" || !props.structured,
      preparing: false,
      leave: (next) => next(),
      withSavedBoard: (forward) => forward({ boardId: "a".repeat(64), revision: 1 }),
    }),
  ),
  command: vi.fn(),
  compact: vi.fn(),
  navigate: vi.fn(),
  boardPrompt: vi.fn(),
  upload: vi.fn<typeof uploadAttachment>(),
  skills: vi.fn(),
  output: vi.fn<typeof getAgentOutput>(),
  paneInput: vi.fn(),
  paneKey: vi.fn(),
  liveChat: vi.fn(),
}));
vi.mock("react-dom", () => ({ createPortal: (children: ReactNode) => children }));
vi.mock("../whiteboard/boardApi", () => ({ boardApi: { prompt: mocks.boardPrompt } }));
vi.mock("./useLiveChat", () => ({ useLiveChat: mocks.liveChat }));
vi.mock("./CloseTabButton", () => ({ CloseTabButton: () => null }));
vi.mock("./ConversationTreeDialog", () => ({ ConversationTreeDialog: () => null }));
vi.mock("../whiteboard/Whiteboard", () => ({ Whiteboard: mocks.whiteboard }));
vi.mock("../../shared/api/apiClient", () => ({
  chatCommand: mocks.command,
  compactAgentConversation: mocks.compact,
  navigateAgentTree: mocks.navigate,
  uploadAttachment: mocks.upload,
  getAgentSkills: mocks.skills,
  getAgentOutput: mocks.output,
  getPaneOutput: mocks.output,
  sendPaneInput: mocks.paneInput,
  sendPaneKey: mocks.paneKey,
  sendAgentKey: vi.fn(),
}));
let renderer: ReactTestRenderer;
let client: QueryClient;
const agent: Agent = {
  agent: "pi",
  pane_id: "w1:p1",
  name: "test",
  agent_status: "idle",
  tab_id: "w1:t1",
  workspace_id: "w1",
  revision: 1,
  focused: false,
};
function render(currentAgent = agent) {
  return (
    <QueryClientProvider client={client}>
      <AgentConsole agent={currentAgent} onBack={() => {}} />
    </QueryClientProvider>
  );
}
async function flush() {
  await act(async () => {
    await new Promise((r) => {
      setTimeout(r, 15);
    });
  });
}
async function openSkills() {
  await act(async () =>
    dispatchTestEvent(
      renderer.root.findAllByType("button").find((button) => button.children.includes(" Skills"))!,
      "onClick",
    ),
  );
  await flush();
}
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.live = {
    snapshot: {
      type: "snapshot",
      version: 2,
      capabilities: { boards: true },
      identity: {
        runtime: randomUUID(),
        pid: 1,
        processStart: "1",
        pane: "w1:p1",
        herdrSocket: "/test.sock",
        sessionId: "s",
        sessionFile: "/s.jsonl",
      },
      epoch: randomUUID(),
      seq: 1,
      busy: false,
      sendPending: false,
      truncated: false,
      messages: [],
      status: { cwd: "/", totalTokens: 0, cost: 0 },
    },
  };
  mocks.liveChat.mockReset().mockImplementation(() => mocks.live);
  mocks.paneInput.mockReset().mockResolvedValue(undefined);
  mocks.paneKey.mockReset().mockResolvedValue(undefined);
  mocks.command.mockReset().mockImplementation(async (...args: Array<unknown>) => ({
    type: "ack",
    id: args[5] ?? randomUUID(),
    outcome: "invoked",
  }));
  mocks.compact.mockReset().mockResolvedValue({ type: "compacted" });
  mocks.navigate.mockReset();
  mocks.boardPrompt.mockReset().mockResolvedValue({ type: "ack", outcome: "invoked" });
  mocks.upload.mockReset().mockResolvedValue(uploadedImage());
  mocks.skills.mockReset().mockResolvedValue({
    skills: [
      {
        name: "review",
        description: "Review the changes",
        path: "/home/.agents/skills/review/SKILL.md",
        scope: "user",
      },
    ],
    truncated: false,
  });
  mocks.output.mockReset().mockImplementation(async (_pane, source = "visible") => ({
    pane_id: agent.pane_id,
    tab_id: "w1:t1",
    workspace_id: "w1",
    revision: 1,
    format: "text",
    source,
    text: source === "visible" ? "Current screen" : "Older terminal history",
    truncated: false,
  }));
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  await act(async () => {
    renderer = create(render());
  });
});
afterEach(async () => {
  await act(async () => renderer.unmount());
  client.clear();
  vi.unstubAllGlobals();
});
it.each([
  "Short title",
  "I think yesterday or today there were new Node security advisories published for",
])("keeps the composer placeholder short for tab %s, idle or working", async (title) => {
  const currentAgent = { ...agent, tab_label: title };
  for (const busy of [false, true]) {
    mocks.live.snapshot = { ...mocks.live.snapshot!, busy };
    await act(async () => renderer.update(render(currentAgent)));
    const textarea = renderer.root.findByType("textarea");
    expect(textarea.props.placeholder).toBe("Message…");
    expect(textarea.props.value).toBe("");
    expect(textarea.props.rows).toBe(1);
    expect(testText(renderer.root.findByType("label"))).toBe(`Message ${title}`);
  }
});

// Replacing the pane boundary mirrors navigation: the previous console (and its
// mutation observer) is gone. Only the page-level draft provider survives.
async function visitConversation(id: string, page = "same-page") {
  const snapshot = mocks.live.snapshot!;
  mocks.live.snapshot = { ...snapshot, identity: { ...snapshot.identity, sessionId: id } };
  await act(async () =>
    renderer.update(
      <QueryClientProvider client={client}>
        <ChatDraftsProvider key={page}>
          <PaneConsole key={id} agent={agent} expectedSessionId={id} onBack={() => {}} />
        </ChatDraftsProvider>
      </QueryClientProvider>,
    ),
  );
}
const editText = (value: string) =>
  act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", { target: { value } }),
  );
const addDraftFiles = (...names: Array<string>) =>
  act(async () =>
    dispatchTestEvent(renderer.root.findByProps({ type: "file" }), "onChange", {
      target: { files: names.map((name) => new File(["image"], name, { type: "image/png" })) },
    }),
  );
const draftFiles = () =>
  renderer.root
    .findAllByProps({ "aria-label": "Attachments" })
    .flatMap((row) => row.findAllByType("img").map((img) => readTestProp(img, "alt")));

it("restores text and ordered attachments per conversation, including image-only drafts, until reload", async () => {
  await visitConversation("A");
  await editText("For A only");
  await addDraftFiles("one.png", "two.png");
  const url = readTestProp(renderer.root.findByProps({ alt: "one.png" }), "src");
  if (typeof url !== "string") {
    throw new Error("Missing attachment preview");
  }
  await visitConversation("B");
  expect(renderer.root.findByType("textarea").props.value).toBe("");
  expect(draftFiles()).toEqual([]);
  await addDraftFiles("for-b.png");
  await visitConversation("A");
  expect(renderer.root.findByType("textarea").props.value).toBe("For A only");
  expect(draftFiles()).toEqual(["one.png", "two.png"]);
  expect(renderer.root.findByProps({ alt: "one.png" }).props.src).toBe(url);
  expect(await (await fetch(url)).text()).toBe("image");
  await visitConversation("B");
  expect(draftFiles()).toEqual(["for-b.png"]);
  await visitConversation("A", "fresh-page");
  await expect(fetch(url)).rejects.toThrow();
  expect(renderer.root.findByType("textarea").props.value).toBe("");
  expect(draftFiles()).toEqual([]);
  expect(mocks.upload).not.toHaveBeenCalled();
  expect(mocks.command).not.toHaveBeenCalled();
});

it.each(["ack", "failure"])(
  "applies a late %s only to the sending conversation",
  async (outcome) => {
    let finish!: () => void;
    mocks.command.mockReturnValueOnce(
      new Promise((resolve, reject) => {
        finish = () =>
          outcome === "ack"
            ? resolve({ type: "ack", outcome: "invoked" })
            : reject(new Error("delivery uncertain"));
      }),
    );
    await visitConversation("A");
    await editText("Same text");
    await addDraftFiles("a.png");
    await act(async () =>
      dispatchTestEvent(renderer.root.findByType("form"), "onSubmit", { preventDefault() {} }),
    );
    await flush();
    await visitConversation("B");
    await editText("Same text");
    await addDraftFiles("b.png");
    await visitConversation("A");
    expect(renderer.root.findByType("textarea").props.readOnly).toBe(true);
    await visitConversation("B");
    await act(async () => finish());
    await flush();
    expect(renderer.root.findByType("textarea").props.value).toBe("Same text");
    expect(draftFiles()).toEqual(["b.png"]);
    await visitConversation("A");
    expect(renderer.root.findByType("textarea").props.readOnly).toBe(false);
    expect(renderer.root.findByType("textarea").props.value).toBe(
      outcome === "ack" ? "" : "Same text",
    );
    expect(draftFiles()).toEqual(outcome === "ack" ? [] : ["a.png"]);
    expect(mocks.command).toHaveBeenCalledTimes(1);
  },
);

const annotationTrays = () => renderer.root.findAllByProps({ "aria-label": "Pending annotations" });
const buttonWithText = (label: string) =>
  renderer.root.findAllByType("button").find((node) => testText(node).trim() === label)!;
const reviewComments = () =>
  act(async () =>
    dispatchTestEvent(
      renderer.root.findByProps({ "aria-controls": "pending-annotation-list" }),
      "onClick",
    ),
  );

async function addComment(comment: string) {
  await act(async () =>
    dispatchTestEvent(
      renderer.root.findByType(AgentFiles),
      "onComment",
      { filePath: "/project/notes.txt", firstLine: 3, lastLine: 3, quote: "Selected line" },
      () => new DOMRect(),
    ),
  );
  await act(async () =>
    dispatchTestEvent(renderer.root.findByProps({ id: "annotation-comment" }), "onChange", {
      target: { value: comment },
    }),
  );
  await act(async () => dispatchTestEvent(buttonWithText("Add comment"), "onClick"));
}

it.each(["ack", "failure"])(
  "restores pending comments across agent switches and applies a late %s only to the sender",
  async (outcome) => {
    vi.stubGlobal("document", {
      body: {},
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("window", {
      getSelection: () => null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        disconnect() {}
      },
    );
    const snapshot = mocks.live.snapshot!;
    mocks.live.snapshot = { ...snapshot, status: { ...snapshot.status, cwd: "/project" } };
    let finish!: () => void;
    mocks.command.mockReturnValueOnce(
      new Promise((resolve, reject) => {
        finish = () =>
          outcome === "ack"
            ? resolve({ type: "ack", outcome: "invoked" })
            : reject(new Error("delivery uncertain"));
      }),
    );

    await visitConversation("A");
    await addComment("Only for A");
    await visitConversation("B");
    expect(annotationTrays()).toHaveLength(0);
    await addComment("Only for B");
    await visitConversation("A");
    expect(testText(annotationTrays()[0])).toContain("1 pending comment");
    await reviewComments();
    expect(testText(annotationTrays()[0])).toContain("Only for A");
    expect(testText(annotationTrays()[0])).toContain("Selected line");
    await act(async () => dispatchTestEvent(buttonWithText("Send comment"), "onClick"));
    await flush();
    expect(mocks.command.mock.calls[0]?.[3]).toContain("Only for A");
    await visitConversation("B");
    await act(async () => finish());
    await flush();
    await reviewComments();
    expect(testText(annotationTrays()[0])).toContain("Only for B");
    await visitConversation("A");
    expect(annotationTrays()).toHaveLength(outcome === "ack" ? 0 : 1);
    expect(mocks.command).toHaveBeenCalledTimes(1);
  },
);

it("preserves a draft typed in the shell while Pi is starting", async () => {
  const tab = {
    pane_id: agent.pane_id,
    tab_id: "w1:t1",
    workspace_id: "w1",
    label: "Starting",
    revision: 1,
  };
  function pane(ready: boolean) {
    return (
      <QueryClientProvider client={client}>
        <PaneConsole tab={tab} agent={ready ? agent : undefined} onBack={() => {}} />
      </QueryClientProvider>
    );
  }
  await act(async () => renderer.update(pane(false)));
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "My first prompt" },
    }),
  );
  await act(async () => renderer.update(pane(true)));
  expect(renderer.root.findByType("textarea").props.value).toBe("My first prompt");
  expect(mocks.command).not.toHaveBeenCalled();
  expect(mocks.paneInput).not.toHaveBeenCalled();
});

it.each([true, false])(
  "transfers shell editor focus and selection only when focused (%s)",
  async (focused) => {
    const tab = {
      pane_id: agent.pane_id,
      tab_id: "w1:t1",
      workspace_id: "w1",
      label: "Starting",
      revision: 1,
    };
    const ownerDocument: FocusOwner = { activeElement: null };
    const editors: Array<{
      focus: ReturnType<typeof vi.fn<() => void>>;
      setSelectionRange: ReturnType<
        typeof vi.fn<(start: number, end: number, direction: string) => void>
      >;
    }> = [];
    function pane(ready: boolean, key = agent.pane_id) {
      return (
        <QueryClientProvider client={client}>
          <PaneConsole
            key={key}
            tab={tab}
            agent={ready ? { ...agent, pane_id: key } : undefined}
            onBack={() => {}}
          />
        </QueryClientProvider>
      );
    }
    await act(async () => {
      renderer.unmount();
      renderer = create(pane(false), {
        createNodeMock: (element) => {
          if (element.type !== "textarea") {
            return null;
          }
          const node = {
            ownerDocument,
            selectionStart: 3,
            selectionEnd: 8,
            selectionDirection: "backward",
            focus: vi.fn(),
            setSelectionRange: vi.fn(),
          };
          node.focus.mockImplementation(() => {
            ownerDocument.activeElement = node;
          });
          editors.push(node);
          return node;
        },
      });
    });
    await act(async () =>
      dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
        target: { value: "Keep typing here" },
      }),
    );
    if (focused) {
      editors[0].focus();
    }
    await act(async () => renderer.update(pane(true)));
    expect(renderer.root.findByType("textarea").props.value).toBe("Keep typing here");
    const chatEditor = editors.at(-1)!;
    expect(chatEditor.focus).toHaveBeenCalledTimes(focused ? 1 : 0);
    if (focused) {
      expect(chatEditor.setSelectionRange).toHaveBeenCalledWith(3, 8, "backward");
    }
    await act(async () => renderer.update(pane(true, "w1:p2")));
    expect(renderer.root.findByType("textarea").props.value).toBe("");
    expect(editors.at(-1)!.focus).not.toHaveBeenCalled();
  },
);

it("confirms before branching and restores the prompt after an epoch-changing snapshot", async () => {
  const original = mocks.live.snapshot!;
  mocks.live.snapshot = {
    ...original,
    messages: [{ id: "saved", role: "user", text: "Original prompt" }],
  };
  await act(async () => renderer.update(render()));
  await act(async () =>
    dispatchTestEvent(renderer.root.findByProps({ "aria-label": "Jump back here" }), "onClick"),
  );
  expect(mocks.navigate).not.toHaveBeenCalled();
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType(MessageBranchDialog), "onClose"),
  );
  expect(mocks.navigate).not.toHaveBeenCalled();
  await act(async () =>
    dispatchTestEvent(renderer.root.findByProps({ "aria-label": "Jump back here" }), "onClick"),
  );
  let finish!: (value: unknown) => void;
  mocks.navigate.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType(MessageBranchDialog), "onConfirm"),
  );
  expect(mocks.navigate).toHaveBeenCalledWith(
    "w1:p1",
    {
      runtime: original.identity.runtime,
      epoch: original.epoch,
      sessionId: original.identity.sessionId,
    },
    "saved",
  );
  const epoch = randomUUID();
  mocks.live.snapshot = { ...original, epoch, messages: [] };
  await act(async () => renderer.update(render()));
  expect(renderer.root.findAllByType(MessageBranchDialog)).toHaveLength(0);
  await act(async () =>
    finish({
      target: { runtime: original.identity.runtime, epoch, sessionId: original.identity.sessionId },
      prompt: { text: "Original prompt", attachments: [] },
    }),
  );
  await flush();
  expect(renderer.root.findByType("textarea").props.value).toBe("Original prompt");
});

it("disables branching while busy and never offers live message IDs", async () => {
  mocks.live.snapshot = {
    ...mocks.live.snapshot!,
    busy: true,
    messages: [
      { id: "saved", role: "assistant", text: "Saved reply" },
      { id: "live:assistant:1", role: "assistant", text: "Streaming reply" },
    ],
  };
  await act(async () => renderer.update(render()));
  const buttons = renderer.root.findAllByProps({ "aria-label": "Jump back here" });
  expect(buttons).toHaveLength(1);
  expect(buttons[0].props.disabled).toBe(true);
});

// Guards the workaround, not Android’s native keyboard/popup behavior.
it("opts out of browser spellcheck in the message composer", () => {
  expect(renderer.root.findByType("textarea").props.spellCheck).toBe(false);
});

it("keeps the tab title in the header and labels replies Agent", async () => {
  const title = "I think yesterday or today there were new Node security advisories published for";
  mocks.live.snapshot = {
    ...mocks.live.snapshot!,
    messages: [{ id: "reply", role: "assistant", text: "All done." }],
  };
  await act(async () => renderer.update(render({ ...agent, tab_label: title })));
  expect(testText(renderer.root.findByType("h2"))).toBe(title);
  const message = renderer.root.findByProps({ "data-message-id": "reply" });
  expect(testText(message.findAllByType("span")[0])).toBe("Agent");
});

async function openActions() {
  await act(async () =>
    dispatchTestEvent(
      renderer.root.findByProps({ "data-ui": "conversation-actions-button" }),
      "onClick",
    ),
  );
}
async function confirmCompact() {
  await openActions();
  await act(async () =>
    dispatchTestEvent(
      renderer.root.findByProps({ role: "menuitem", "aria-label": "Compact conversation" }),
      "onClick",
    ),
  );
}
function compactNow() {
  return renderer.root.findAllByType("button").find((b) => b.children.includes("Compact now"))!;
}
async function enableCompact() {
  mocks.live.snapshot = { ...mocks.live.snapshot!, capabilities: { compact: true } };
  await act(async () => renderer.update(render()));
}
it("resolves relative Markdown images using Pi's cwd and updates when the context changes", async () => {
  const snapshot = mocks.live.snapshot!;
  mocks.live.snapshot = {
    ...snapshot,
    messages: [
      { id: "u", role: "user", text: "![User](./user.png)" },
      { id: "a", role: "assistant", text: "![Preview](.worktrees/task/preview.png)" },
      { id: "t", role: "thinking", text: "![Thinking](./thinking.png)" },
    ],
    status: { ...snapshot.status, cwd: "/workspace/project" },
  };
  await act(async () => renderer.update(render()));
  const image = () => renderer.root.findByProps({ alt: "Preview" });
  expect(image().props.src).toBe(
    "/api/local-images?path=%2Fworkspace%2Fproject%2F.worktrees%2Ftask%2Fpreview.png",
  );
  expect(renderer.root.findByProps({ alt: "User" }).props.src).toBe(
    "/api/local-images?path=%2Fworkspace%2Fproject%2F.%2Fuser.png",
  );
  mocks.live.snapshot = {
    ...mocks.live.snapshot,
    status: { ...snapshot.status, cwd: "/workspace/other" },
  };
  await act(async () => renderer.update(render()));
  expect(image().props.src).toBe(
    "/api/local-images?path=%2Fworkspace%2Fother%2F.worktrees%2Ftask%2Fpreview.png",
  );
});

it("cancels compact confirmation with Cancel or Escape without invoking Pi or changing the draft", async () => {
  await enableCompact();
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "keep this" },
    }),
  );
  await confirmCompact();
  expect(
    renderer.root.findByProps({ "data-ui": "conversation-actions-button" }).props["aria-expanded"],
  ).toBe(false);
  await act(async () =>
    dispatchTestEvent(
      renderer.root.findAllByType("button").find((b) => b.children.includes("Cancel"))!,
      "onClick",
    ),
  );
  expect(compactNow()).toBeUndefined();
  await confirmCompact();
  const event = { key: "Escape", preventDefault: vi.fn(), stopPropagation: vi.fn() };
  await act(async () =>
    dispatchTestEvent(
      renderer.root.findByProps({ "data-ui": "conversation-compaction" }),
      "onKeyDown",
      event,
    ),
  );
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(event.stopPropagation).toHaveBeenCalledOnce();
  expect(compactNow()).toBeUndefined();
  expect(renderer.root.findByType("textarea").props.value).toBe("keep this");
  expect(mocks.compact).not.toHaveBeenCalled();
});

it("explains and compacts separately from Skills, waits for completion and preserves text/images", async () => {
  await enableCompact();
  let complete!: () => void;
  mocks.compact.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        complete = resolve;
      }),
  );
  const file = new File(["image"], "image.png", { type: "image/png" });
  await act(async () => {
    await dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "keep my draft" },
    });
    await dispatchTestEvent(renderer.root.findByProps({ type: "file" }), "onChange", {
      target: { files: [file] },
    });
  });
  await confirmCompact();
  expect(JSON.stringify(renderer.toJSON())).toContain("does not clear the conversation");
  const click = captureTestEvent(compactNow(), "onClick");
  await act(async () => {
    const first = click();
    const second = click();
    await Promise.all([first, second]);
  });
  await flush();
  expect(mocks.compact).toHaveBeenCalledOnce();
  expect(mocks.command).not.toHaveBeenCalled();
  expect(mocks.upload).not.toHaveBeenCalled();
  expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
  expect(JSON.stringify(renderer.toJSON())).toContain("waiting for Pi to finish");
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Conversation compacted.");
  expect(renderer.root.findByType("textarea").props.readOnly).toBe(false);
  await act(async () => complete());
  await flush();
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Conversation compacted.");
  expect(JSON.stringify(renderer.toJSON())).not.toContain("waiting for Pi to finish");
  expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(false);
  expect(renderer.root.findByType("textarea").props.value).toBe("keep my draft");
  expect(renderer.root.findAllByProps({ "aria-label": "Attachments" })).toHaveLength(1);
});

it("resumes waiting after reconnecting to the same running compaction", async () => {
  await enableCompact();
  let complete!: () => void;
  mocks.compact.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        complete = resolve;
      }),
  );
  await confirmCompact();
  await act(async () => dispatchTestEvent(compactNow(), "onClick"));
  const initial = mocks.live.snapshot!;
  mocks.live = { error: "Reconnecting to Pi…" };
  await act(async () => renderer.update(render()));
  mocks.live = { snapshot: { ...initial, seq: 2, busy: true, compacting: true } };
  await act(async () => renderer.update(render()));
  expect(JSON.stringify(renderer.toJSON())).toContain("Compacting…");
  expect(JSON.stringify(renderer.toJSON())).not.toContain("outcome uncertain");
  expect(JSON.stringify(renderer.toJSON())).toContain("waiting for Pi to finish");
  await act(async () => complete());
  expect(mocks.compact).toHaveBeenCalledOnce();
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Conversation compacted.");
  expect(JSON.stringify(renderer.toJSON())).not.toContain("waiting for Pi to finish");
});

it.each(["before", "after"])(
  "shows recovered compaction progress when the request fails %s reconnecting, without inferring success",
  async (timing) => {
    await enableCompact();
    let fail!: (error: Error) => void;
    mocks.compact.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          fail = reject;
        }),
    );
    await act(async () =>
      dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
        target: { value: "keep this" },
      }),
    );
    await confirmCompact();
    await act(async () => dispatchTestEvent(compactNow(), "onClick"));
    const initial = mocks.live.snapshot!;
    mocks.live = { error: "Reconnecting to Pi…" };
    await act(async () => renderer.update(render()));
    if (timing === "before") {
      await act(async () => fail(new Error("Compaction outcome uncertain")));
    }
    mocks.live = { snapshot: { ...initial, seq: 2, busy: true, compacting: true } };
    await act(async () => renderer.update(render()));
    if (timing === "after") {
      await act(async () => fail(new Error("Compaction outcome uncertain")));
    }
    expect(JSON.stringify(renderer.toJSON())).toContain("Pi is still compacting");
    expect(renderer.root.findAllByProps({ role: "alert" })).toHaveLength(0);
    expect(JSON.stringify(renderer.toJSON())).not.toContain("Conversation compacted.");
    expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
    mocks.live = { snapshot: { ...initial, seq: 3, busy: false, compacting: false } };
    await act(async () => renderer.update(render()));
    expect(JSON.stringify(renderer.toJSON())).toContain("outcome uncertain");
    expect(JSON.stringify(renderer.toJSON())).not.toContain("Conversation compacted.");
    expect(renderer.root.findByType("textarea").props.value).toBe("keep this");
    expect(mocks.compact).toHaveBeenCalledOnce();
  },
);

it("does not recover an invalidated request from a replacement or older compaction snapshot", async () => {
  await enableCompact();
  let complete!: () => void;
  mocks.compact.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        complete = resolve;
      }),
  );
  await confirmCompact();
  await act(async () => dispatchTestEvent(compactNow(), "onClick"));
  const initial = mocks.live.snapshot!;
  mocks.live.snapshot = { ...initial, epoch: randomUUID(), busy: true, compacting: true };
  await act(async () => renderer.update(render()));
  expect(JSON.stringify(renderer.toJSON())).toContain("outcome uncertain");
  mocks.live.snapshot = { ...initial, seq: 3, busy: true, compacting: true };
  await act(async () => renderer.update(render()));
  await act(async () => complete());
  expect(JSON.stringify(renderer.toJSON())).toContain("outcome uncertain");
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Conversation compacted.");
  expect(mocks.compact).toHaveBeenCalledOnce();
});

it("labels terminal compaction without invoking the UI action and preserves the draft", async () => {
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "keep this draft" },
    }),
  );
  mocks.live.snapshot = { ...mocks.live.snapshot!, busy: true, compacting: true };
  await act(async () => renderer.update(render()));
  expect(JSON.stringify(renderer.toJSON())).toContain("Compacting…");
  expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
  expect(renderer.root.findByType("textarea").props.readOnly).toBe(false);
  expect(renderer.root.findByType("textarea").props.value).toBe("keep this draft");
  expect(mocks.compact).not.toHaveBeenCalled();
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Conversation compacted.");

  // Automatic compaction may continue into another agent turn.
  mocks.live.snapshot = { ...mocks.live.snapshot, compacting: false };
  await act(async () => renderer.update(render()));
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Compacting…");
  expect(JSON.stringify(renderer.toJSON())).toContain("Working");
  mocks.live.snapshot = { ...mocks.live.snapshot, busy: false };
  await act(async () => renderer.update(render()));
  expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(false);
  expect(renderer.root.findByType("textarea").props.value).toBe("keep this draft");
});

it.each(["unsupported", "disconnected"])("disables compact when %s", async (mode) => {
  await enableCompact();
  if (mode === "unsupported") {
    mocks.live.snapshot = { ...mocks.live.snapshot!, capabilities: {} };
  }
  if (mode === "disconnected") {
    mocks.live.error = "Connection lost";
  }
  await act(async () => renderer.update(render()));
  await openActions();
  const button = renderer.root.findByProps({
    role: "menuitem",
    "aria-label": "Compact conversation",
  });
  expect(button.props["aria-disabled"]).toBe(true);
  expect(testText(button.findByType("small"))).toMatch(/Connect|reload|idle/);
  await act(async () => dispatchTestEvent(button, "onClick"));
  expect(compactNow()).toBeUndefined();
  expect(mocks.compact).not.toHaveBeenCalled();
});

it("invalidates an open compact confirmation on replacement and rechecks busy state before execution", async () => {
  await enableCompact();
  await confirmCompact();
  const oldClick = captureTestEvent(compactNow(), "onClick");
  mocks.live.snapshot = { ...mocks.live.snapshot!, busy: true };
  await act(async () => renderer.update(render()));
  expect(compactNow().props.disabled).toBe(true);
  await act(async () => oldClick());
  expect(mocks.compact).not.toHaveBeenCalled();
  mocks.live.snapshot = { ...mocks.live.snapshot, busy: false };
  await act(async () => renderer.update(render()));
  await confirmCompact();
  mocks.live.snapshot = { ...mocks.live.snapshot, epoch: randomUUID() };
  await act(async () => renderer.update(render()));
  expect(compactNow()).toBeUndefined();
});

it.each(["disconnect", "replacement", "error"])(
  "retains draft and reports %s without retry or false compact success",
  async (mode) => {
    await enableCompact();
    let complete!: () => void;
    let fail!: (error: Error) => void;
    mocks.compact.mockImplementation(
      () =>
        new Promise<void>((resolve, reject) => {
          complete = resolve;
          fail = reject;
        }),
    );
    await act(async () =>
      dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
        target: { value: "retain me" },
      }),
    );
    await confirmCompact();
    await act(async () => dispatchTestEvent(compactNow(), "onClick"));
    await flush();
    if (mode === "disconnect") {
      mocks.live.error = "Connection lost";
    }
    if (mode === "replacement") {
      mocks.live.snapshot = { ...mocks.live.snapshot!, epoch: randomUUID() };
    }
    await act(async () => renderer.update(render()));
    if (mode === "replacement") {
      expect(JSON.stringify(renderer.toJSON())).toContain("outcome uncertain");
    }
    if (mode === "disconnect") {
      expect(JSON.stringify(renderer.toJSON())).toContain("Pi may still be compacting");
      expect(JSON.stringify(renderer.toJSON())).not.toContain("outcome uncertain");
    }
    await act(async () => (mode === "error" ? fail(new Error("Nothing to compact")) : complete()));
    await flush();
    expect(JSON.stringify(renderer.toJSON())).not.toContain("Conversation compacted.");
    expect(JSON.stringify(renderer.toJSON())).toContain(
      mode === "error" ? "Nothing to compact" : "outcome uncertain",
    );
    expect(renderer.root.findByType("textarea").props.value).toBe("retain me");
    expect(mocks.compact).toHaveBeenCalledOnce();
  },
);

it.each(["codex", "claude", "other"])(
  "opens a %s tab in a usable terminal without connecting to Pi chat",
  async (kind) => {
    await act(async () => renderer.unmount());
    mocks.liveChat.mockClear();
    mocks.live = { error: "A saved Pi session is required for live chat" };
    const terminalAgent = { ...agent, agent: kind, tab_label: "My CLI" };
    await act(async () => {
      renderer = create(render(terminalAgent));
    });
    await flush();
    expect(renderer.root.findByProps({ "data-testid": "output-panel" }).props["aria-label"]).toBe(
      "Terminal output",
    );
    expect(renderer.root.findByType("pre").children).toEqual(["Current screen"]);
    expect(renderer.root.findByType("h2").children).toEqual(["My CLI"]);
    expect(mocks.liveChat).not.toHaveBeenCalled();
    expect(JSON.stringify(renderer.toJSON())).not.toContain("A saved Pi session");
    expect(renderer.root.findAllByProps({ "aria-label": "Switch to Chat view" })).toHaveLength(0);
    await act(async () =>
      dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
        target: { value: "Check my code" },
      }),
    );
    await act(async () =>
      dispatchTestEvent(renderer.root.findByType("form"), "onSubmit", { preventDefault() {} }),
    );
    await flush();
    expect(mocks.paneInput).toHaveBeenCalledWith(agent.pane_id, "Check my code");
    expect(renderer.root.findByType("textarea").props.value).toBe("");
    await act(async () =>
      dispatchTestEvent(
        renderer.root.findAllByType("button").find((button) => button.children.includes("Enter"))!,
        "onClick",
      ),
    );
    await flush();
    expect(mocks.paneKey).toHaveBeenCalledWith(agent.pane_id, "enter");
    expect(mocks.command).not.toHaveBeenCalled();
  },
);

it("retains non-Pi terminal input after a failed send without retrying through Pi", async () => {
  mocks.paneInput.mockRejectedValueOnce(new Error("Terminal unavailable"));
  await act(async () => renderer.update(render({ ...agent, agent: "codex" })));
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "Keep this text" },
    }),
  );
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("form"), "onSubmit", { preventDefault() {} }),
  );
  await flush();
  expect(renderer.root.findByType("textarea").props.value).toBe("Keep this text");
  expect(JSON.stringify(renderer.toJSON())).toContain("Terminal unavailable");
  expect(mocks.paneInput).toHaveBeenCalledOnce();
  expect(mocks.command).not.toHaveBeenCalled();
});

it("uses Pi chat again when a non-Pi CLI in the same pane is replaced by Pi", async () => {
  await act(async () => renderer.update(render({ ...agent, agent: "codex" })));
  await act(async () => renderer.update(render()));
  expect(renderer.root.findByProps({ "data-testid": "output-panel" }).props["data-view"]).toBe(
    "chat",
  );
  expect(mocks.liveChat).toHaveBeenLastCalledWith(agent.pane_id, true, undefined);
});

it("keeps a newly started Pi in chat while it waits for its saved session", async () => {
  mocks.live = {};
  await act(async () => renderer.update(render()));
  expect(renderer.root.findByProps({ "data-testid": "output-panel" }).props["data-view"]).toBe(
    "chat",
  );
  expect(JSON.stringify(renderer.toJSON())).toContain("Starting Pi…");
});

it("shows retry progress without an error screen and preserves the draft", async () => {
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "Keep my draft" },
    }),
  );
  mocks.live = { reconnecting: true };
  await act(async () => renderer.update(render()));
  expect(JSON.stringify(renderer.toJSON())).toContain("Reconnecting to Pi…");
  expect(renderer.root.findAllByProps({ role: "alert" })).toHaveLength(0);
  expect(renderer.root.findByType("textarea").props.value).toBe("Keep my draft");
  expect(mocks.command).not.toHaveBeenCalled();
});

it("shows the live terminal by default and keeps loaded history when the agent starts working", async () => {
  await act(async () =>
    dispatchTestEvent(
      renderer.root.findByProps({ "aria-label": "Switch to Terminal view" }),
      "onClick",
    ),
  );
  await flush();
  expect(mocks.output.mock.calls[0].slice(0, 2)).toEqual([agent.pane_id, "visible"]);
  const historyButton = () =>
    renderer.root
      .findAllByType("button")
      .find(
        (button) =>
          button.children.includes("Load history") || button.children.includes("Refresh history"),
      )!;
  expect(historyButton().props.disabled).toBe(false);
  await act(async () => dispatchTestEvent(historyButton(), "onClick"));
  await flush();
  expect(renderer.root.findByType("pre").children).toEqual(["Older terminal history"]);
  await act(async () => renderer.update(render({ ...agent, agent_status: "working" })));
  expect(historyButton().props.disabled).toBe(true);
  expect(renderer.root.findByType("pre").children).toEqual(["Older terminal history"]);
  expect(mocks.output.mock.calls.map((call) => call[1])).toEqual(["visible", "recent_unwrapped"]);
});

it("selects and searches skills without sending or losing draft text and images", async () => {
  mocks.live.snapshot = { ...mocks.live.snapshot!, capabilities: { skills: true }, busy: true };
  await act(async () => renderer.update(render()));
  const file = new File(["image"], "image.png", { type: "image/png" });
  await act(async () => {
    await dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "check my diff" },
    });
    await dispatchTestEvent(renderer.root.findByProps({ type: "file" }), "onChange", {
      target: { files: [file] },
    });
  });
  await openSkills();
  expect(mocks.skills).toHaveBeenCalledOnce();
  await act(async () =>
    dispatchTestEvent(renderer.root.findByProps({ role: "option" }), "onClick"),
  );
  expect(renderer.root.findByType("textarea").props.value).toBe("/skill:review check my diff");
  expect(renderer.root.findAllByProps({ "aria-label": "Attachments" })).toHaveLength(1);
  expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
  expect(mocks.command).not.toHaveBeenCalled();
  await openSkills();
  await act(async () =>
    dispatchTestEvent(renderer.root.findByProps({ role: "combobox" }), "onChange", {
      target: { value: "rev" },
    }),
  );
  expect(renderer.root.findAllByProps({ role: "option" })).toHaveLength(1);
  await act(async () =>
    dispatchTestEvent(renderer.root.findByProps({ role: "combobox" }), "onKeyDown", {
      key: "Enter",
      nativeEvent: {},
      preventDefault() {},
    }),
  );
  expect(renderer.root.findByType("textarea").props.value).toBe("/skill:review check my diff");
  expect(mocks.command).not.toHaveBeenCalled();
});

it("reselects a typed skill without duplicating it or opening the picker automatically", async () => {
  mocks.live.snapshot = { ...mocks.live.snapshot!, capabilities: { skills: true } };
  await act(async () => renderer.update(render()));
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "/skill:review" },
    }),
  );
  await flush();
  expect(renderer.root.findAllByProps({ "data-testid": "skill-picker" })).toHaveLength(0);
  expect(renderer.root.findByType("textarea").props.value).toBe("/skill:review");
  expect(mocks.skills).not.toHaveBeenCalled();
  await openSkills();
  await act(async () =>
    dispatchTestEvent(renderer.root.findByProps({ role: "option" }), "onClick"),
  );
  expect(renderer.root.findByType("textarea").props.value).toBe("/skill:review ");
  expect(mocks.command).not.toHaveBeenCalled();
});

it("shows skill errors and empty states, hides stale choices on disconnect, and keeps slash drafts", async () => {
  mocks.live.snapshot = { ...mocks.live.snapshot!, capabilities: { skills: true } };
  mocks.skills.mockRejectedValueOnce(new Error("Skills offline"));
  await act(async () => renderer.update(render()));
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", { target: { value: "/" } }),
  );
  await openSkills();
  expect(JSON.stringify(renderer.toJSON())).toContain("Skills offline");
  expect(renderer.root.findAllByProps({ role: "option" })).toHaveLength(0);
  mocks.skills.mockResolvedValueOnce({ skills: [], truncated: false });
  await act(async () =>
    dispatchTestEvent(
      renderer.root.findAllByType("button").find((b) => b.children.includes("Try again"))!,
      "onClick",
    ),
  );
  await flush();
  expect(JSON.stringify(renderer.toJSON())).toContain("No skills loaded");
  mocks.live.error = "Reconnecting";
  await act(async () => renderer.update(render()));
  expect(JSON.stringify(renderer.toJSON())).toContain("Connect to Pi live chat");
  expect(renderer.root.findByType("textarea").props.value).toBe("/");
  await act(async () =>
    dispatchTestEvent(renderer.root.findByProps({ role: "combobox" }), "onKeyDown", {
      key: "Escape",
      nativeEvent: {},
      preventDefault() {},
      stopPropagation() {},
    }),
  );
  expect(renderer.root.findAllByProps({ "data-testid": "skill-picker" })).toHaveLength(0);
  expect(renderer.root.findByType("textarea").props.value).toBe("/");
});

it("previews all ten local draft images without uploading, sending or discarding the draft", async () => {
  vi.stubGlobal("document", { body: {}, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const files = Array.from(
    { length: 10 },
    (_, i) => new File(["image"], `draft-${i}.png`, { type: "image/png" }),
  );
  await act(async () => {
    await dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "Keep my draft" },
    });
    await dispatchTestEvent(renderer.root.findByProps({ type: "file" }), "onChange", {
      target: { files },
    });
  });
  const previews = renderer.root.findByProps({ "aria-label": "Attachments" }).findAllByType("img");
  await act(async () =>
    dispatchTestEvent(renderer.root.findByProps({ "aria-label": "Preview image 10" }), "onClick"),
  );
  const modal = () => renderer.root.findByProps({ "data-ui": "chat-image-preview" });
  expect(modal().findByType("img").props.src).toBe(previews[9].props.src);
  expect(modal().findByType("img").props.alt).toBe("draft-9.png");
  await act(async () =>
    dispatchTestEvent(modal().findByProps({ "aria-label": "Next image" }), "onClick"),
  );
  expect(modal().findByType("img").props.src).toBe(previews[0].props.src);
  expect(testText(modal().findByProps({ role: "status" }))).toBe("Image 1 of 10");
  await act(async () => dispatchTestEvent(modal(), "onClose", { currentTarget: { open: false } }));
  expect(renderer.root.findAllByProps({ "data-ui": "chat-image-preview" })).toHaveLength(0);
  expect(renderer.root.findByType("textarea").props.value).toBe("Keep my draft");
  expect(
    renderer.root.findByProps({ "aria-label": "Attachments" }).findAllByType("img"),
  ).toHaveLength(10);
  expect(mocks.upload).not.toHaveBeenCalled();
  expect(mocks.command).not.toHaveBeenCalled();
});

it("previews restored upload IDs and closes if the displayed attachment is removed", async () => {
  vi.stubGlobal("document", { body: {}, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const ids = [`${randomUUID()}.png`, `${randomUUID()}.png`];
  await openActions();
  const treeAction = renderer.root.findByProps({ role: "menuitem", "aria-label": "Tree" });
  expect(treeAction.findAllByType("svg")).toHaveLength(1);
  expect(renderer.root.findAllByProps({ "aria-label": "Open conversation paths" })).toHaveLength(0);
  expect(renderer.root.findAllByProps({ "aria-label": "Change model" })).toHaveLength(0);
  for (const label of ["Model", "Thinking level"]) {
    const action = renderer.root.findByProps({ role: "menuitem", "aria-label": label });
    expect(action.findAllByType("svg")).toHaveLength(1);
  }
  await act(async () => dispatchTestEvent(treeAction, "onClick"));
  const tree = renderer.root.findByType(ConversationTreeDialog);
  await act(async () => {
    await dispatchTestEvent(tree, "onRestorePrompt", "Restored draft", ids);
    await dispatchTestEvent(tree, "onClose");
  });
  await act(async () =>
    dispatchTestEvent(renderer.root.findByProps({ "aria-label": "Preview image 2" }), "onClick"),
  );
  expect(
    renderer.root.findByProps({ "data-ui": "chat-image-preview" }).findByType("img").props.src,
  ).toBe(`/api/uploads/${ids[1]}`);
  await act(async () =>
    dispatchTestEvent(renderer.root.findByProps({ "aria-label": "Remove image 2" }), "onClick"),
  );
  expect(renderer.root.findAllByProps({ "data-ui": "chat-image-preview" })).toHaveLength(0);
  expect(renderer.root.findByType("textarea").props.value).toBe("Restored draft");
  expect(mocks.upload).not.toHaveBeenCalled();
  expect(mocks.command).not.toHaveBeenCalled();
});

it("accepts ten images across selections, caps overflow and restores capacity after removal", async () => {
  const files = Array.from(
    { length: 11 },
    (_, i) => new File(["image"], `image-${i}.png`, { type: "image/png" }),
  );
  const select = async (selected: Array<File>) =>
    act(async () =>
      dispatchTestEvent(renderer.root.findByProps({ type: "file" }), "onChange", {
        target: { files: selected },
      }),
    );
  const previews = () =>
    renderer.root.findByProps({ "aria-label": "Attachments" }).findAllByType("img");
  await select(files.slice(0, 4));
  expect(
    renderer.root.findByProps({ "aria-label": "Attach images or videos" }).props.disabled,
  ).toBe(false);
  await select(files.slice(4));
  expect(previews().map((image) => readTestProp(image, "alt"))).toEqual(
    files.slice(0, 10).map((file) => file.name),
  );
  expect(
    renderer.root.findByProps({ "aria-label": "Attach images or videos" }).props.disabled,
  ).toBe(true);
  expect(JSON.stringify(renderer.toJSON())).toContain("Choose up to 10 PNG");
  await act(async () =>
    dispatchTestEvent(renderer.root.findByProps({ "aria-label": "Remove image 10" }), "onClick"),
  );
  expect(
    renderer.root.findByProps({ "aria-label": "Attach images or videos" }).props.disabled,
  ).toBe(false);
  await select([files[10]]);
  expect(previews()).toHaveLength(10);
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("form"), "onSubmit", { preventDefault() {} }),
  );
  await flush();
  expect(mocks.upload).toHaveBeenCalledTimes(10);
  expect(mocks.upload.mock.calls.map(([file]) => file.name)).toEqual(
    [...files.slice(0, 9), files[10]].map((file) => file.name),
  );
  expect(mocks.command).toHaveBeenCalledWith(
    agent.pane_id,
    expect.anything(),
    "prompt",
    "",
    expect.arrayContaining(Array(10).fill(expect.any(String))),
    expect.any(String),
  );
  expect(mocks.command.mock.calls[0][4]).toHaveLength(10);
});

it("previews and sends a video without text", async () => {
  const file = new File(["clip"], "clip.mp4", { type: "video/mp4" });
  const video = uploadedImage("12345678-1234-1234-1234-123456789abc.mp4");
  mocks.upload.mockResolvedValueOnce(video);
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onPaste", {
      clipboardData: { files: [file] },
      preventDefault() {},
    }),
  );
  expect(
    renderer.root.findByProps({ "aria-label": "Preview video 1" }).findByType("video"),
  ).toBeDefined();
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("form"), "onSubmit", { preventDefault() {} }),
  );
  await flush();
  expect(mocks.upload).toHaveBeenCalledWith(file);
  expect(mocks.command).toHaveBeenCalledOnce();
  expect(mocks.command.mock.calls[0]).toContainEqual([video.id]);
});
it("pastes clipboard images into the existing attachment upload flow", async () => {
  const file = new File(["image"], "clipboard.png", { type: "image/png" });
  const preventDefault = vi.fn();
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onPaste", {
      clipboardData: { files: [file] },
      preventDefault,
    }),
  );
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(renderer.root.findAllByProps({ "aria-label": "Attachments" })).toHaveLength(1);
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("form"), "onSubmit", { preventDefault() {} }),
  );
  await flush();
  expect(mocks.upload).toHaveBeenCalledWith(file);
  expect(mocks.command).toHaveBeenCalledOnce();
});

it("leaves normal text pastes untouched and validates pasted image formats", async () => {
  const preventDefault = vi.fn();
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onPaste", {
      clipboardData: { files: [] },
      preventDefault,
    }),
  );
  expect(preventDefault).not.toHaveBeenCalled();
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onPaste", {
      clipboardData: { files: [new File(["svg"], "image.svg", { type: "image/svg+xml" })] },
      preventDefault,
    }),
  );
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(renderer.root.findAllByProps({ "aria-label": "Attachments" })).toHaveLength(0);
  expect(JSON.stringify(renderer.toJSON())).toContain("PNG, JPEG, GIF or WebP");
});

it("submits on Enter only when sendable, without interfering with newlines or IME", async () => {
  const requestSubmit = vi.fn();
  const preventDefault = vi.fn();
  const event = {
    key: "Enter",
    nativeEvent: { isComposing: false, keyCode: 13 },
    currentTarget: { form: { requestSubmit } },
    preventDefault,
  };
  await dispatchTestEvent(renderer.root.findByType("textarea"), "onKeyDown", event);
  expect(requestSubmit).not.toHaveBeenCalled();
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "hello" },
    }),
  );
  const keydown = captureTestEvent(renderer.root.findByType("textarea"), "onKeyDown");
  preventDefault.mockClear();
  await keydown({ ...event, shiftKey: true });
  await keydown({ ...event, nativeEvent: { isComposing: true } });
  await keydown({ ...event, nativeEvent: { isComposing: false, keyCode: 229 } });
  expect(preventDefault).not.toHaveBeenCalled();
  await keydown({ ...event, repeat: true });
  expect(requestSubmit).not.toHaveBeenCalled();
  await keydown(event);
  expect(requestSubmit).toHaveBeenCalledOnce();
});

it("clears an acknowledged text-and-image send without waiting for any Pi event", async () => {
  const file = new File(["image"], "image.png", { type: "image/png" });
  await act(async () => {
    await dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "hello" },
    });
    await dispatchTestEvent(renderer.root.findByProps({ type: "file" }), "onChange", {
      target: { files: [file] },
    });
  });
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("form"), "onSubmit", { preventDefault() {} }),
  );
  await flush();
  expect(mocks.command).toHaveBeenCalledOnce();
  expect(renderer.root.findByType("textarea").props.readOnly).toBe(false);
  expect(renderer.root.findByType("textarea").props.value).toBe("");
  expect(renderer.root.findAllByProps({ "aria-label": "Attachments" })).toHaveLength(0);
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Clear draft / new message");
  mocks.live.snapshot = { ...mocks.live.snapshot!, seq: 3, busy: false };
  await act(async () => renderer.update(render()));
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "next" },
    }),
  );
  expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(false);
});
it.each(["", "keep me"])("retains text %j and images when forwarding fails", async (draft) => {
  mocks.command.mockRejectedValue(new Error("Connection lost"));
  const file = new File(["image"], "image.png", { type: "image/png" });
  await act(async () => {
    await dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: draft },
    });
    await dispatchTestEvent(renderer.root.findByProps({ type: "file" }), "onChange", {
      target: { files: [file] },
    });
  });
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("form"), "onSubmit", { preventDefault() {} }),
  );
  await flush();
  expect(renderer.root.findByType("textarea").props.value).toBe(draft);
  expect(renderer.root.findAllByProps({ "aria-label": "Attachments" })).toHaveLength(1);
  expect(renderer.root.findByType("textarea").props.readOnly).toBe(false);
  expect(
    renderer.root.findByProps({ "aria-label": "Attach images or videos" }).props.disabled,
  ).toBe(false);
  expect(renderer.root.findAllByProps({ "data-testid": "send-spinner" })).toHaveLength(0);
  expect(JSON.stringify(renderer.toJSON())).toContain("Couldn’t confirm your message was sent.");
  expect(mocks.command).toHaveBeenCalledOnce();
});
it("does not erase a newer draft when Pi sends more chat updates", async () => {
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "old" },
    }),
  );
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("form"), "onSubmit", { preventDefault() {} }),
  );
  await flush();
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "new draft" },
    }),
  );
  mocks.live.snapshot = { ...mocks.live.snapshot!, seq: 2, busy: true };
  await act(async () => renderer.update(render()));
  expect(renderer.root.findByType("textarea").props.value).toBe("new draft");
});
it("ignores a late stop ACK after the agent becomes idle and starts again", async () => {
  let acknowledge!: () => void;
  mocks.command.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        acknowledge = resolve;
      }),
  );
  mocks.live.snapshot = { ...mocks.live.snapshot!, busy: true };
  await act(async () => renderer.update(render()));
  await act(async () =>
    dispatchTestEvent(
      renderer.root.findAllByType("button").find((b) => b.children.includes("Stop"))!,
      "onClick",
    ),
  );
  await flush();
  mocks.live.snapshot = { ...mocks.live.snapshot, busy: false };
  await act(async () => renderer.update(render()));
  mocks.live.snapshot = { ...mocks.live.snapshot, busy: true };
  await act(async () => renderer.update(render()));
  await act(async () => acknowledge());
  await flush();
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Abort invoked");
  expect(
    renderer.root.findAllByType("button").find((b) => b.children.includes("Stop"))?.props.disabled,
  ).toBe(false);
});

it("preserves the conversation on a disconnect while disabling send and stop", async () => {
  mocks.live = {
    snapshot: {
      ...mocks.live.snapshot!,
      busy: true,
      messages: [{ id: "user", role: "user", text: "conversation stays" }],
    },
    error: "Reconnecting to Pi…",
  };
  await act(async () => renderer.update(render()));
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "next" },
    }),
  );
  expect(JSON.stringify(renderer.toJSON())).toContain("conversation stays");
  expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
  const stop = renderer.root
    .findAllByType("button")
    .find((button) => button.children.includes("Stop"));
  expect(stop?.props.disabled).toBe(true);
});
it("preserves drafts and images through recovery without replaying commands", async () => {
  const file = new File(["image"], "image.png", { type: "image/png" });
  await act(async () => {
    await dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "keep this draft" },
    });
    await dispatchTestEvent(renderer.root.findByProps({ type: "file" }), "onChange", {
      target: { files: [file] },
    });
  });
  mocks.live.error = "Reconnecting to Pi…";
  await act(async () => renderer.update(render()));
  expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
  expect(renderer.root.findByType("textarea").props.value).toBe("keep this draft");
  expect(renderer.root.findAllByProps({ "aria-label": "Attachments" })).toHaveLength(1);
  delete mocks.live.error;
  await act(async () => renderer.update(render()));
  expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(false);
  expect(renderer.root.findByType("textarea").props.value).toBe("keep this draft");
  expect(mocks.command).not.toHaveBeenCalled();
  expect(mocks.upload).not.toHaveBeenCalled();
});

it("never replays an uncertain in-flight send when the stream recovers", async () => {
  let fail!: (error: Error) => void;
  mocks.command.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
  );
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "uncertain send" },
    }),
  );
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("form"), "onSubmit", { preventDefault() {} }),
  );
  await flush();
  mocks.live.error = "Reconnecting to Pi…";
  await act(async () => renderer.update(render()));
  await act(async () => fail(new Error("Delivery uncertain")));
  await flush();
  delete mocks.live.error;
  await act(async () => renderer.update(render()));
  expect(mocks.command).toHaveBeenCalledOnce();
  expect(renderer.root.findByType("textarea").props.value).toBe("uncertain send");
  expect(renderer.root.findByType("textarea").props.readOnly).toBe(false);
});

it("keeps the captured board through a missing live snapshot and same-session recovery", async () => {
  const initial = mocks.live.snapshot!;
  await act(async () =>
    dispatchTestEvent(renderer.root.findByProps({ "aria-label": "Open whiteboard" }), "onClick"),
  );
  const captured = renderer.root.findByType(Whiteboard).props.target;
  // A transport-level unavailable frame removes the live snapshot. It does not
  // establish that the conversation or Pi runtime has actually been replaced.
  mocks.live = { error: "Temporarily unavailable" };
  await act(async () => renderer.update(render()));
  expect(renderer.root.findAllByType(Whiteboard)).toHaveLength(1);
  expect(renderer.root.findByType(Whiteboard).props.agentState).toBe("disconnected");
  expect(renderer.root.findByType(Whiteboard).props.target).toBe(captured);
  for (const state of [
    { seq: 2, sendPending: true, busy: false },
    { seq: 3, sendPending: false, busy: true },
    { seq: 4, sendPending: false, busy: false },
  ]) {
    mocks.live = { snapshot: { ...initial, ...state } };
    await act(async () => renderer.update(render()));
    expect(renderer.root.findByType(Whiteboard).props.target).toBe(captured);
    expect(renderer.root.findByType(Whiteboard).props.agentState).toBe(
      state.sendPending ? "waiting" : state.busy ? "working" : "ready",
    );
  }
  expect(mocks.command).not.toHaveBeenCalled();
  expect(mocks.upload).not.toHaveBeenCalled();
});

it.each(["epoch", "runtime", "sessionId"] as const)(
  "still closes the old board when recovery confirms a different %s",
  async (field) => {
    const initial = mocks.live.snapshot!;
    await act(async () =>
      dispatchTestEvent(renderer.root.findByProps({ "aria-label": "Open whiteboard" }), "onClick"),
    );
    mocks.live = { error: "Temporarily unavailable" };
    await act(async () => renderer.update(render()));
    expect(renderer.root.findAllByType(Whiteboard)).toHaveLength(1);
    const replacement =
      field === "epoch"
        ? { ...initial, epoch: randomUUID() }
        : { ...initial, identity: { ...initial.identity, [field]: randomUUID() } };
    mocks.live = { snapshot: replacement };
    await act(async () => renderer.update(render()));
    expect(renderer.root.findAllByType(Whiteboard)).toHaveLength(0);
    expect(mocks.command).not.toHaveBeenCalled();
  },
);

async function openBoard() {
  await act(async () =>
    dispatchTestEvent(renderer.root.findByProps({ "aria-label": "Open whiteboard" }), "onClick"),
  );
}
async function typeMessage(value: string) {
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", { target: { value } }),
  );
}
function submitMessage() {
  return dispatchTestEvent(renderer.root.findByType("form"), "onSubmit", { preventDefault() {} });
}
it("uses one full chat composer in the board and sends its queued images to the selected board", async () => {
  const file = new File(["image"], "image.png", { type: "image/png" });
  const image = uploadedImage();
  mocks.upload.mockResolvedValueOnce(image);
  await typeMessage("Existing chat draft");
  await act(async () =>
    dispatchTestEvent(renderer.root.findByProps({ type: "file" }), "onChange", {
      target: { files: [file] },
    }),
  );
  await openBoard();
  expect(renderer.root.findByType("textarea").props.value).toBe("Existing chat draft");
  expect(renderer.root.findAllByProps({ "aria-label": "Attachments" })).toHaveLength(1);
  expect(renderer.root.findAllByProps({ "aria-label": "Open whiteboard" })).toHaveLength(0);
  expect(renderer.root.findByProps({ "data-testid": "chat-transcript" })).toBeDefined();
  await openSkills();
  expect(renderer.root.findByProps({ "aria-label": "Search skills" })).toBeDefined();
  await act(async () =>
    dispatchTestEvent(renderer.root.findByProps({ "aria-label": "Close skills" }), "onClick"),
  );
  await typeMessage("");
  await act(async () => {
    await submitMessage();
    await submitMessage();
  });
  await flush();
  expect(mocks.boardPrompt).toHaveBeenCalledOnce();
  expect(mocks.boardPrompt.mock.calls[0][1]).toMatchObject({
    text: "",
    attachments: [image.id],
    boardId: "a".repeat(64),
    revision: 1,
  });
  expect(mocks.upload).toHaveBeenCalledExactlyOnceWith(file);
  expect(mocks.command).not.toHaveBeenCalled();
  expect(renderer.root.findAllByProps({ "aria-label": "Attachments" })).toHaveLength(0);
});
it("retains uncertain dock text and its error across Back/reopen without replay", async () => {
  mocks.boardPrompt.mockRejectedValueOnce(new Error("Delivery uncertain"));
  await openBoard();
  await typeMessage("Keep this question");
  await act(async () => submitMessage());
  await flush();
  expect(renderer.root.findByType("textarea").props.value).toBe("Keep this question");
  await act(async () => dispatchTestEvent(renderer.root.findByType(Whiteboard), "onClose"));
  await openBoard();
  expect(renderer.root.findByType("textarea").props.value).toBe("Keep this question");
  expect(testText(renderer.root)).toContain("Your draft is still here.");
  expect(mocks.boardPrompt).toHaveBeenCalledOnce();
});
it.each(["busy", "closed", "epoch"])(
  "revalidates a captured dock send against %s state",
  async (state) => {
    await openBoard();
    await typeMessage("Do not send stale text");
    const submit = captureTestEvent(renderer.root.findByType("form"), "onSubmit");
    if (state === "closed") {
      await act(async () => dispatchTestEvent(renderer.root.findByType(Whiteboard), "onClose"));
    } else if (state === "busy") {
      mocks.live.snapshot = { ...mocks.live.snapshot!, busy: true };
    } else {
      mocks.live.snapshot = { ...mocks.live.snapshot!, epoch: randomUUID() };
    }
    await act(async () => renderer.update(render()));
    await act(async () => submit({ preventDefault() {} }));
    expect(mocks.boardPrompt).not.toHaveBeenCalled();
  },
);
it("does not clear a replacement session's draft when an old dock send is acknowledged", async () => {
  let resolve!: (value: unknown) => void;
  mocks.boardPrompt.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  await openBoard();
  await typeMessage("Identical text in another session");
  await act(async () => submitMessage());
  await flush();
  mocks.live.snapshot = { ...mocks.live.snapshot!, epoch: randomUUID() };
  await act(async () => renderer.update(render()));
  expect(renderer.root.findAllByType(Whiteboard)).toHaveLength(0);
  await act(async () => resolve({ type: "ack", outcome: "invoked" }));
  await flush();
  expect(renderer.root.findByType("textarea").props.value).toBe(
    "Identical text in another session",
  );
  expect(mocks.boardPrompt).toHaveBeenCalledOnce();
});

it("requires reloading a legacy extension instead of accepting an unconfirmable send", async () => {
  mocks.live.snapshot = { ...mocks.live.snapshot!, version: 1 };
  await act(async () => renderer.update(render()));
  await openSkills();
  expect(mocks.skills).not.toHaveBeenCalled();
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "message" },
    }),
  );
  expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
  expect(JSON.stringify(renderer.toJSON())).toContain("Run /reload in Pi");
});
it("keeps an unacknowledged draft across a Pi restart", async () => {
  let failForward!: (error: Error) => void;
  mocks.command.mockImplementationOnce(
    () =>
      new Promise((_done, reject) => {
        failForward = reject;
      }),
  );
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "original draft" },
    }),
  );
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("form"), "onSubmit", { preventDefault() {} }),
  );
  await flush();
  mocks.live.snapshot = {
    ...mocks.live.snapshot!,
    identity: { ...mocks.live.snapshot!.identity, runtime: randomUUID() },
  };
  await act(async () => renderer.update(render()));
  await act(async () => failForward(new Error("Pi connection lost; delivery uncertain")));
  await flush();
  expect(renderer.root.findByType("textarea").props.value).toBe("original draft");
  expect(renderer.root.findByType("textarea").props.readOnly).toBe(false);
});
it("locks the composer only through upload and forwarding, then uses Pi busy/idle to gate sending", async () => {
  let acknowledge!: (value: { type: string; id: string; outcome: string }) => void;
  mocks.command.mockImplementationOnce(
    () =>
      new Promise((done) => {
        acknowledge = done;
      }),
  );
  let finishUpload!: (value: UploadedImage) => void;
  mocks.upload.mockImplementationOnce(
    () =>
      new Promise((done) => {
        finishUpload = done;
      }),
  );
  const file = new File(["image"], "image.png", { type: "image/png" });
  await act(async () => {
    await dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "hello" },
    });
    await dispatchTestEvent(renderer.root.findByProps({ type: "file" }), "onChange", {
      target: { files: [file] },
    });
  });
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("form"), "onSubmit", { preventDefault() {} }),
  );
  await flush();
  const assertWaiting = () => {
    const form = renderer.root.findByType("form");
    expect(form.findByProps({ "data-ui": "prompt-composer-surface" }).props["aria-busy"]).toBe(
      true,
    );
    for (const button of form.findAllByType("button")) {
      expect(button.props.disabled).toBe(true);
    }
    expect(form.findByType("textarea").props.readOnly).toBe(true);
    expect(form.findByProps({ type: "file" }).props.disabled).toBe(true);
    expect(form.findAllByProps({ "data-testid": "send-spinner" })).toHaveLength(1);
    expect(JSON.stringify(renderer.toJSON())).not.toContain("Waiting for Pi to receive");
    expect(JSON.stringify(renderer.toJSON())).not.toContain("Sending to Pi");
  };
  assertWaiting();
  const activity = renderer.root.findByProps({ "data-testid": "chat-activity" });
  expect(activity.findAllByType("button")).toHaveLength(0);
  expect(JSON.stringify(renderer.toJSON())).toContain("Uploading image 1 of 1…");
  expect(mocks.command).not.toHaveBeenCalled();
  await act(async () => finishUpload(uploadedImage()));
  await flush();
  mocks.live.snapshot = { ...mocks.live.snapshot!, seq: 2, sendPending: true };
  await act(async () => renderer.update(render()));
  assertWaiting();
  expect(JSON.stringify(renderer.toJSON())).toContain("Sending message…");
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Uploading image");
  const id = mocks.command.mock.calls[0][5];
  await act(async () => acknowledge({ type: "ack", id, outcome: "invoked" }));
  await flush();
  expect(renderer.root.findByType("textarea").props.readOnly).toBe(false);
  expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
  expect(JSON.stringify(renderer.toJSON())).toContain("Waiting for agent activity…");
  expect(renderer.root.findByProps({ "data-testid": "chat-activity" })).toBe(activity);
  expect(activity.findAllByType("button")).toHaveLength(0);
  expect(renderer.root.findByType("form").findAllByProps({ role: "status" })).toHaveLength(0);
  mocks.live.snapshot = { ...mocks.live.snapshot, seq: 3, busy: true, sendPending: false };
  await act(async () => renderer.update(render()));
  expect(
    renderer.root.findByProps({ "data-ui": "prompt-composer-surface" }).props["aria-busy"],
  ).toBe(false);
  expect(renderer.root.findByType("textarea").props.readOnly).toBe(false);
  expect(renderer.root.findByProps({ type: "file" }).props.disabled).toBe(false);
  expect(
    renderer.root.findByProps({ "aria-label": "Attach images or videos" }).props.disabled,
  ).toBe(false);
  expect(renderer.root.findAllByProps({ "data-testid": "send-spinner" })).toHaveLength(0);
  expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Waiting for agent activity…");
  expect(renderer.root.findByProps({ "data-testid": "chat-activity" })).toBe(activity);
  expect(activity.findByProps({ "data-ui": "status-indicator" }).children).toContain("Working");
});
it.each(["text", "image"])(
  "resumes transcript following immediately for a new %s send without waiting for ACK or echo",
  async (kind) => {
    const viewport = {
      scrollHeight: 1000,
      clientHeight: 200,
      top: 0,
      get scrollTop() {
        return this.top;
      },
      set scrollTop(value: number) {
        this.top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight));
      },
    };
    await act(async () => {
      renderer.unmount();
      renderer = create(render(), {
        createNodeMock: (node) => {
          const props: unknown = node.props;
          return typeof props === "object" &&
            props !== null &&
            "data-ui" in props &&
            props["data-ui"] === "chat-transcript"
            ? viewport
            : null;
        },
      });
    });
    const transcript = () => renderer.root.findByProps({ "data-ui": "chat-transcript" });
    expect(viewport.scrollTop).toBe(800);
    await act(async () => dispatchTestEvent(transcript(), "onWheel", { deltaY: -500 }));
    viewport.scrollTop = 300;
    await act(async () => dispatchTestEvent(transcript(), "onScroll"));
    // An empty, rejected submission must not leave reading mode.
    await act(async () =>
      dispatchTestEvent(renderer.root.findByType("form"), "onSubmit", { preventDefault() {} }),
    );
    expect(viewport.scrollTop).toBe(300);
    let resolve!: () => void;
    const pending = new Promise<void>((done) => {
      resolve = done;
    });
    if (kind === "image") {
      mocks.upload.mockReturnValueOnce(pending.then(() => uploadedImage()));
      await act(async () =>
        dispatchTestEvent(renderer.root.findByProps({ type: "file" }), "onChange", {
          target: { files: [new File(["image"], "image.png", { type: "image/png" })] },
        }),
      );
    } else {
      mocks.command.mockReturnValueOnce(pending.then(() => ({ type: "ack", outcome: "invoked" })));
      await act(async () =>
        dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
          target: { value: "New turn" },
        }),
      );
    }
    expect(viewport.scrollTop).toBe(300);
    const submit = captureTestEvent(renderer.root.findByType("form"), "onSubmit");
    await act(async () => submit({ preventDefault() {} }));
    expect(viewport.scrollTop).toBe(800);
    // The live echo grows the transcript without another explicit follow request.
    viewport.scrollHeight = 1200;
    mocks.live.snapshot = {
      ...mocks.live.snapshot!,
      messages: [{ id: "new", role: "user", text: "New turn" }],
    };
    await act(async () => renderer.update(render()));
    expect(viewport.scrollTop).toBe(1000);
    // Reading upward again during this send must still pause following.
    await act(async () => dispatchTestEvent(transcript(), "onWheel", { deltaY: -12 }));
    viewport.scrollTop = 988;
    await act(async () => dispatchTestEvent(transcript(), "onScroll"));
    // A stale repeated submission is guarded and must not resume following again.
    await act(async () => submit({ preventDefault() {} }));
    expect(viewport.scrollTop).toBe(988);
    await act(async () => resolve());
    await flush();
    viewport.scrollHeight = 1400;
    await act(async () => renderer.update(render()));
    expect(viewport.scrollTop).toBe(988);
  },
);
it("shows visible feedback while a text message is being forwarded", async () => {
  let acknowledge!: (value: unknown) => void;
  mocks.command.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        acknowledge = resolve;
      }),
  );
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "hello" },
    }),
  );
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("form"), "onSubmit", { preventDefault() {} }),
  );
  await flush();
  const transcript = renderer.root.findByProps({ "data-testid": "chat-transcript" });
  const activity = transcript.findByProps({ "data-testid": "chat-activity" });
  expect(activity.props.role).toBe("status");
  expect(activity.findByProps({ "data-ui": "status-indicator" }).children).toContain(
    "Sending message…",
  );
  expect(activity.findAllByType("button")).toHaveLength(0);
  expect(renderer.root.findByType("form").findAllByProps({ role: "status" })).toHaveLength(0);
  // A live start event takes precedence even if the forwarding ACK is delayed.
  mocks.live.snapshot = { ...mocks.live.snapshot!, busy: true, sendPending: true };
  await act(async () => renderer.update(render()));
  expect(renderer.root.findByProps({ "data-testid": "chat-activity" })).toBe(activity);
  expect(activity.findByProps({ "data-ui": "status-indicator" }).children).toContain("Working");
  expect(activity.findAllByType("button")).toHaveLength(1);
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Sending message…");
  await act(async () => acknowledge({ type: "ack", outcome: "invoked" }));
  await flush();
  expect(renderer.root.findByProps({ "data-testid": "chat-activity" })).toBe(activity);
  mocks.live.snapshot = { ...mocks.live.snapshot, busy: false, sendPending: false };
  await act(async () => renderer.update(render()));
  expect(renderer.root.findAllByProps({ "data-testid": "chat-activity" })).toHaveLength(0);
});

it("shows uncertain sends in a dismissible snackbar with a terminal action, not a retry", async () => {
  mocks.command.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  const file = new File(["image"], "image.png", { type: "image/png" });
  await act(async () => {
    await dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "keep this draft" },
    });
    await dispatchTestEvent(renderer.root.findByProps({ type: "file" }), "onChange", {
      target: { files: [file] },
    });
  });
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("form"), "onSubmit", { preventDefault() {} }),
  );
  await flush();
  expect(renderer.root.findByProps({ "data-testid": "snackbar" })).toBeDefined();
  expect(JSON.stringify(renderer.toJSON())).toContain("Couldn’t confirm your message was sent.");
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Failed to fetch");
  expect(renderer.root.findByType("form").findAllByProps({ role: "alert" })).toHaveLength(0);
  expect(renderer.root.findAllByType("button").some((b) => b.children.includes("Try again"))).toBe(
    false,
  );
  const open = renderer.root
    .findAllByType("button")
    .find((b) => b.children.includes("Open terminal"))!;
  await act(async () => dispatchTestEvent(open, "onClick"));
  await flush();
  expect(renderer.root.findByProps({ "aria-label": "Switch to Chat view" })).toBeDefined();
  await act(async () =>
    dispatchTestEvent(
      renderer.root.findByProps({ "aria-label": "Switch to Chat view" }),
      "onClick",
    ),
  );
  expect(renderer.root.findByType("textarea").props.value).toBe("keep this draft");
  expect(renderer.root.findAllByProps({ "aria-label": "Attachments" })).toHaveLength(1);
  expect(renderer.root.findAllByProps({ "data-testid": "snackbar" })).toHaveLength(0);
  expect(mocks.command).toHaveBeenCalledOnce();
});

it("dismisses the snackbar without clearing the draft or inventing handoff progress", async () => {
  mocks.command.mockRejectedValueOnce(new Error("Delivery uncertain"));
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "keep me" },
    }),
  );
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("form"), "onSubmit", { preventDefault() {} }),
  );
  await flush();
  mocks.live.snapshot = { ...mocks.live.snapshot!, sendPending: true };
  await act(async () => renderer.update(render()));
  await act(async () =>
    dispatchTestEvent(
      renderer.root.findByProps({ "aria-label": "Dismiss notification" }),
      "onClick",
    ),
  );
  expect(renderer.root.findAllByProps({ "data-testid": "snackbar" })).toHaveLength(0);
  expect(renderer.root.findByType("textarea").props.value).toBe("keep me");
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Waiting for agent activity…");
  expect(mocks.command).toHaveBeenCalledOnce();
});

it.each(["disconnect", "busy", "replacement", "handoff"])(
  "does not retry a failed upload against %s state",
  async (mode) => {
    mocks.upload.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const file = new File(["image"], "image.png", { type: "image/png" });
    await act(async () =>
      dispatchTestEvent(renderer.root.findByProps({ type: "file" }), "onChange", {
        target: { files: [file] },
      }),
    );
    await act(async () =>
      dispatchTestEvent(renderer.root.findByType("form"), "onSubmit", { preventDefault() {} }),
    );
    await flush();
    if (mode === "disconnect") {
      mocks.live.error = "Reconnecting";
    }
    if (mode === "busy") {
      mocks.live.snapshot = { ...mocks.live.snapshot!, busy: true };
    }
    if (mode === "replacement") {
      mocks.live.snapshot = { ...mocks.live.snapshot!, epoch: randomUUID() };
    }
    if (mode === "handoff") {
      mocks.live.snapshot = { ...mocks.live.snapshot!, sendPending: true };
    }
    await act(async () => renderer.update(render()));
    const retry = renderer.root
      .findAllByType("button")
      .find((b) => b.children.includes("Try again"))!;
    expect(retry.props.disabled).toBe(true);
    await act(async () => dispatchTestEvent(retry, "onClick"));
    expect(mocks.upload).toHaveBeenCalledOnce();
    expect(mocks.command).not.toHaveBeenCalled();
  },
);

it("updates multi-image progress and retains attachments after upload failure for manual retry", async () => {
  let finishFirst!: (value: UploadedImage) => void;
  let failSecond!: (error: Error) => void;
  mocks.upload
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFirst = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failSecond = reject;
        }),
    );
  const files = ["one.png", "two.png"].map(
    (name) => new File(["image"], name, { type: "image/png" }),
  );
  await act(async () => {
    await dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "compare these" },
    });
    await dispatchTestEvent(renderer.root.findByProps({ type: "file" }), "onChange", {
      target: { files },
    });
  });
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("form"), "onSubmit", { preventDefault() {} }),
  );
  await flush();
  expect(JSON.stringify(renderer.toJSON())).toContain("Uploading image 1 of 2…");
  const firstId = `${randomUUID()}.png`;
  await act(async () => finishFirst(uploadedImage(firstId)));
  await flush();
  expect(JSON.stringify(renderer.toJSON())).toContain("Uploading image 2 of 2…");
  await act(async () => failSecond(new Error("Upload failed")));
  await flush();
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Uploading image");
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Sending message…");
  expect(JSON.stringify(renderer.toJSON())).toContain(
    "Image upload failed. Your message wasn’t sent.",
  );
  expect(JSON.stringify(renderer.toJSON())).toContain("Your draft and attachments are still here.");
  expect(renderer.root.findByType("textarea").props.value).toBe("compare these");
  expect(renderer.root.findByType("textarea").props.readOnly).toBe(false);
  expect(renderer.root.findAllByProps({ "aria-label": "Attachments" })).toHaveLength(1);
  expect(mocks.command).not.toHaveBeenCalled();
  // Retrying is explicit and reuses the first upload, rather than starting over.
  const retry = renderer.root
    .findAllByType("button")
    .find((b) => b.children.includes("Try again"))!;
  expect(retry.props.disabled).toBe(false);
  await act(async () => dispatchTestEvent(retry, "onClick"));
  await flush();
  expect(mocks.upload).toHaveBeenCalledTimes(3);
  expect(mocks.command).toHaveBeenCalledOnce();
  expect(mocks.command.mock.calls[0][4][0]).toBe(firstId);
  expect(renderer.root.findByType("textarea").props.value).toBe("");
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Uploading image");
});

it("does not show handoff progress after an uncertain send or during reconnect", async () => {
  mocks.live.snapshot = { ...mocks.live.snapshot!, sendPending: true };
  await act(async () => renderer.update(render()));
  expect(JSON.stringify(renderer.toJSON())).toContain("Waiting for agent activity…");
  mocks.live.error = "Reconnecting";
  await act(async () => renderer.update(render()));
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Waiting for agent activity…");
  delete mocks.live.error;
  mocks.live.snapshot = { ...mocks.live.snapshot, sendPending: false };
  await act(async () => renderer.update(render()));
  let rejectSend!: (error: Error) => void;
  mocks.command.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        rejectSend = reject;
      }),
  );
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "keep this" },
    }),
  );
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("form"), "onSubmit", { preventDefault() {} }),
  );
  await flush();
  mocks.live.snapshot = { ...mocks.live.snapshot, sendPending: true };
  await act(async () => {
    renderer.update(render());
    rejectSend(new Error("Delivery uncertain"));
  });
  await flush();
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Sending message…");
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Waiting for agent activity…");
  expect(JSON.stringify(renderer.toJSON())).toContain("Couldn’t confirm your message was sent.");
  expect(renderer.root.findByType("textarea").props.value).toBe("keep this");
  expect(mocks.command).toHaveBeenCalledOnce();
});

it("shows startup and failure states while keeping send disabled", async () => {
  mocks.live = {};
  await act(async () => renderer.update(render()));
  const state = renderer.root.findByProps({ role: "status" });
  expect(state.props["aria-busy"]).toBe("true");
  expect(JSON.stringify(renderer.toJSON())).toContain("Starting Pi…");
  expect(renderer.root.findAllByProps({ role: "alert" })).toHaveLength(0);
  expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
  mocks.live = { error: "Cannot reach Pi" };
  await act(async () => renderer.update(render()));
  expect(renderer.root.findByProps({ role: "alert" }).findByType("p").children).toEqual([
    "Cannot reach Pi",
  ]);
  expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
});

it("does not expose pinned terminal controls using a retained reconnecting baseline", async () => {
  const initial = mocks.live.snapshot!;
  mocks.live = { snapshot: initial, error: "Reconnecting to Pi…" };

  await act(async () => renderer.update(renderPinnedRoute0()));
  expect(renderer.root.findAllByProps({ "aria-label": "Terminal controls" })).toHaveLength(0);
  expect(mocks.paneKey).not.toHaveBeenCalled();
  expect(mocks.command).not.toHaveBeenCalled();
  mocks.live = { snapshot: { ...initial, epoch: randomUUID() } };
  await act(async () => renderer.update(renderPinnedRoute0()));
  expect(renderer.root.findAllByProps({ "aria-label": "Terminal controls" })).toHaveLength(1);
});

it("suspends an inactive conversation without discarding text or attachments", async () => {
  const file = new File(["image"], "keep.png", { type: "image/png" });
  await act(async () => {
    await dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "Keep this" },
    });
    await dispatchTestEvent(renderer.root.findByProps({ type: "file" }), "onChange", {
      target: { files: [file] },
    });
  });
  const suspended = (value: boolean) => (
    <QueryClientProvider client={client}>
      <AgentConsole agent={agent} onBack={() => {}} expectedSessionId="s" suspended={value} />
    </QueryClientProvider>
  );
  await act(async () => renderer.update(suspended(true)));
  expect(renderer.root.findAllByType("textarea")).toHaveLength(0);
  expect(mocks.liveChat).toHaveBeenLastCalledWith(agent.pane_id, false, undefined);
  expect(mocks.command).not.toHaveBeenCalled();
  await act(async () => renderer.update(suspended(false)));
  expect(renderer.root.findByType("textarea").props.value).toBe("Keep this");
  expect(renderer.root.findAllByProps({ "aria-label": "Attachments" })).toHaveLength(1);
  expect(mocks.upload).not.toHaveBeenCalled();
});

it.each(["runtime", "epoch"])(
  "does not automatically reopen a routed board on confirmed %s replacement",
  async (field) => {
    await act(async () => renderer.update(renderPinnedRoute1()));
    expect(renderer.root.findAllByType(Whiteboard)).toHaveLength(1);
    const initial = mocks.live.snapshot!;
    mocks.live = {
      snapshot:
        field === "epoch"
          ? { ...initial, epoch: randomUUID() }
          : { ...initial, identity: { ...initial.identity, runtime: randomUUID() } },
    };
    await act(async () => renderer.update(renderPinnedRoute1()));
    expect(renderer.root.findAllByType(Whiteboard)).toHaveLength(0);
    expect(mocks.boardPrompt).not.toHaveBeenCalled();
  },
);

it("audit: an unsaved routed board does not silently follow a replacement conversation", async () => {
  await act(async () => renderer.update(renderPinnedRoute2()));
  expect(renderer.root.findAllByType(Whiteboard)).toHaveLength(1);
  const initial = mocks.live.snapshot!;
  mocks.live = {
    snapshot: { ...initial, identity: { ...initial.identity, sessionId: "replacement" } },
  };
  await act(async () => renderer.update(renderPinnedRoute2()));
  expect(renderer.root.findAllByType(Whiteboard)).toHaveLength(0);
});

it("uses routed board views without losing the shared draft", async () => {
  const onViewChange = vi.fn();
  const routed = (routeView: "chat" | "whiteboard") => (
    <QueryClientProvider client={client}>
      <AgentConsole
        agent={agent}
        onBack={() => {}}
        expectedSessionId="s"
        routeView={routeView}
        onViewChange={onViewChange}
      />
    </QueryClientProvider>
  );
  await act(async () => renderer.update(routed("chat")));
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("textarea"), "onChange", {
      target: { value: "Keep my draft" },
    }),
  );
  await act(async () =>
    dispatchTestEvent(renderer.root.findByProps({ "aria-label": "Open whiteboard" }), "onClick"),
  );
  expect(onViewChange).toHaveBeenCalledWith("whiteboard", "s");
  await act(async () => renderer.update(routed("whiteboard")));
  const board = renderer.root.findByType(Whiteboard);
  expect(renderer.root.findByType("textarea").props.value).toBe("Keep my draft");
  await act(async () => dispatchTestEvent(board, "onClose"));
  expect(onViewChange).toHaveBeenCalledWith("chat", "s");
  await act(async () => renderer.update(routed("chat")));
  expect(renderer.root.findAllByType(Whiteboard)).toHaveLength(0);
  expect(renderer.root.findByType("textarea").props.value).toBe("Keep my draft");
});

it("reports both retirements when a saved conversation board is explicitly reopened", async () => {
  const onViewChange = vi.fn();
  const routed = (routeView: "chat" | "whiteboard") => (
    <QueryClientProvider client={client}>
      <AgentConsole
        agent={agent}
        onBack={() => {}}
        routeView={routeView}
        onViewChange={onViewChange}
      />
    </QueryClientProvider>
  );
  for (let cycle = 0; cycle < 2; cycle++) {
    await act(async () => renderer.update(routed("whiteboard")));
    expect(renderer.root.findAllByType(Whiteboard)).toHaveLength(1);
    const initial = mocks.live.snapshot;
    if (!initial) {
      throw new Error("Expected initial snapshot");
    }
    mocks.whiteboard.mockClear();
    mocks.live = { snapshot: { ...initial, epoch: randomUUID() } };
    await act(async () => renderer.update(routed("whiteboard")));
    expect(mocks.whiteboard).not.toHaveBeenCalled();
    expect(renderer.root.findAllByType(Whiteboard)).toHaveLength(0);
    expect(onViewChange).toHaveBeenCalledTimes(cycle + 1);
    expect(onViewChange).toHaveBeenLastCalledWith("chat", initial.identity.sessionId);
    await act(async () => renderer.update(routed("chat")));
  }
});

function routedWhiteboard() {
  return (
    <QueryClientProvider client={client}>
      <AgentConsole agent={agent} onBack={() => {}} routeView="whiteboard" onViewChange={vi.fn()} />
    </QueryClientProvider>
  );
}

it("opens a routed board on mount and retires replacement epochs before committing children", async () => {
  const initial = mocks.live.snapshot;
  if (!initial) {
    throw new Error("Expected initial live snapshot");
  }
  await act(async () => renderer.unmount());
  mocks.whiteboard.mockClear();
  await act(async () => {
    renderer = create(routedWhiteboard());
  });
  expect(mocks.whiteboard).toHaveBeenCalled();
  expect(mocks.whiteboard.mock.calls.every(([props]) => props.target.epoch === initial.epoch)).toBe(
    true,
  );
  mocks.whiteboard.mockClear();
  const replacement = { ...initial, epoch: randomUUID() };
  mocks.live = { snapshot: replacement };
  await act(async () => renderer.update(routedWhiteboard()));
  // A confirmed replacement retires the routed board rather than silently
  // opening a new one. No obsolete OR replacement child may commit.
  expect(mocks.whiteboard).not.toHaveBeenCalled();
  expect(renderer.root.findAllByType(Whiteboard)).toHaveLength(0);
  expect(mocks.command).not.toHaveBeenCalled();
  expect(mocks.boardPrompt).not.toHaveBeenCalled();
});

it.each(["chat", "whiteboard", "terminal"] as const)(
  "never exposes commands for a reused pane on a %s session link",
  async (routeView) => {
    await act(async () =>
      renderer.update(
        <QueryClientProvider client={client}>
          <AgentConsole
            agent={agent}
            onBack={() => {}}
            expectedSessionId="old"
            routeView={routeView}
            onViewChange={vi.fn()}
          />
        </QueryClientProvider>,
      ),
    );
    expect(JSON.stringify(renderer.toJSON())).toContain("different conversation");
    expect(renderer.root.findAllByType("textarea")).toHaveLength(0);
    expect(renderer.root.findAllByType(Whiteboard)).toHaveLength(0);
    expect(mocks.command).not.toHaveBeenCalled();
    expect(mocks.boardPrompt).not.toHaveBeenCalled();
    expect(mocks.paneInput).not.toHaveBeenCalled();
  },
);

it.each([true, false])(
  "opens a terminal whiteboard link only for the matching live conversation (%s)",
  async (matching) => {
    await act(async () => renderer.unmount());
    const browser = new EventTarget();
    const search = "?pane=w1%3Ap1&session=" + (matching ? "s" : "old-session") + "&whiteboard=1";
    const replaceState = vi.fn();
    Object.assign(browser, {
      location: { search, href: "https://fernblick.example/" + search },
      history: { state: { fernblickPaneId: "w1:p1" }, replaceState },
      localStorage: { getItem: () => null },
    });
    vi.stubGlobal("window", browser);
    await act(async () => {
      renderer = create(render());
    });
    await flush();
    expect(renderer.root.findAllByType(Whiteboard)).toHaveLength(matching ? 1 : 0);
    expect(replaceState).toHaveBeenCalled();
    expect(mocks.command).not.toHaveBeenCalled();
    expect(mocks.boardPrompt).not.toHaveBeenCalled();
    if (matching) {
      const board = renderer.root.findByType(Whiteboard);
      expect(board.props.agentName).toBe("test");
      expect(board.props.target.sessionId).toBe("s");
      await act(async () => dispatchTestEvent(board, "onClose"));
      expect(renderer.root.findAllByType(Whiteboard)).toHaveLength(0);
    } else {
      expect(JSON.stringify(renderer.toJSON())).toContain("different Pi conversation");
    }
  },
);

const renderPinnedRoute2 = () => (
  <QueryClientProvider client={client}>
    <AgentConsole agent={agent} onBack={() => {}} routeView="whiteboard" onViewChange={vi.fn()} />
  </QueryClientProvider>
);
const renderPinnedRoute1 = () => (
  <QueryClientProvider client={client}>
    <AgentConsole agent={agent} onBack={() => {}} routeView="whiteboard" onViewChange={vi.fn()} />
  </QueryClientProvider>
);
const renderPinnedRoute0 = () => (
  <QueryClientProvider client={client}>
    <AgentConsole agent={agent} onBack={() => {}} routeView="terminal" expectedSessionId="s" />
  </QueryClientProvider>
);

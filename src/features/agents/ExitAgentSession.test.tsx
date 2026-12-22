import { dispatchTestEvent } from "../../shared/lib/dispatchTestEvent";
import { act } from "react";
import { create } from "react-test-renderer";
import type { ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CloseTabButton } from "./CloseTabButton";
import { closePane, closeTab, exitAgentSession } from "../../shared/api/apiClient";
import type { AgentStatus } from "../../shared/api/contracts";

vi.mock(import("../../shared/api/apiClient"), async (importOriginal) => ({
  ...(await importOriginal()),
  closePane: vi.fn(),
  closeTab: vi.fn(),
  exitAgentSession: vi.fn(),
}));
let renderer: ReactTestRenderer;
let client: QueryClient;
const nativeDialog = { showModal: vi.fn(), close: vi.fn() };
const onClosed = vi.fn();
const button = (label: string) =>
  renderer.root.findAllByType("button").find((node) => node.children.includes(label))!;
async function mount(status: AgentStatus = "idle", agentRunning = true) {
  await act(async () => {
    renderer = create(
      <QueryClientProvider client={client}>
        <CloseTabButton
          paneId="w1:p1"
          agentRunning={agentRunning}
          agentTarget="named-agent"
          agentStatus={status}
          tabId="w1:t1"
          label="My agent"
          onClosed={onClosed}
        />
      </QueryClientProvider>,
      { createNodeMock: (node) => (node.type === "dialog" ? nativeDialog : null) },
    );
  });
}
async function confirm() {
  await act(async () =>
    dispatchTestEvent(renderer.root.findByType("form"), "onSubmit", { preventDefault() {} }),
  );
  await act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  });
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(exitAgentSession).mockResolvedValue(undefined);
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
  client.clear();
  vi.unstubAllGlobals();
});
it("confirms exit, keeps the tab selected, and refreshes agents and past sessions", async () => {
  await mount();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  await act(async () =>
    dispatchTestEvent(renderer.root.findByProps({ "data-testid": "edit-tab-button" }), "onClick"),
  );
  await act(async () => dispatchTestEvent(button("Exit agent session"), "onClick"));
  expect(exitAgentSession).not.toHaveBeenCalled();
  expect(JSON.stringify(renderer.toJSON())).toContain(
    "terminal tab will stay open under Shell tabs",
  );
  await confirm();
  expect(exitAgentSession).toHaveBeenCalledExactlyOnceWith("named-agent");
  expect(nativeDialog.close).toHaveBeenCalledOnce();
  expect(onClosed).not.toHaveBeenCalled();
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ["agents"] });
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ["saved-chats"] });
});
it("shows refusal without closing or automatically retrying", async () => {
  await mount();
  vi.mocked(exitAgentSession).mockRejectedValue(new Error("Pi terminal has an unsent draft"));
  await act(async () => dispatchTestEvent(button("Exit agent session"), "onClick"));
  await confirm();
  expect(renderer.root.findByProps({ role: "alert" }).children).toEqual([
    "Pi terminal has an unsent draft",
  ]);
  expect(exitAgentSession).toHaveBeenCalledOnce();
  expect(nativeDialog.close).not.toHaveBeenCalled();
  expect(onClosed).not.toHaveBeenCalled();
});
it.each([true, false])(
  "confirms pane close by ID without closing sibling panes (agent: %s)",
  async (agentRunning) => {
    await mount("idle", agentRunning);
    await act(async () => dispatchTestEvent(button("Close this pane"), "onClick"));
    expect(closePane).not.toHaveBeenCalled();
    expect(renderer.root.findByType("h2").children).toEqual(["Close pane w1:p1?"]);
    await confirm();
    expect(closePane).toHaveBeenCalledExactlyOnceWith("w1:p1");
    expect(closeTab).not.toHaveBeenCalled();
    expect(onClosed).toHaveBeenCalledOnce();
  },
);
it("disables exit while working", async () => {
  await mount("working");
  expect(button("Exit agent session").props.disabled).toBe(true);
});
it("does not offer exit for a shell", async () => {
  await mount("idle", false);
  expect(button("Exit agent session")).toBeUndefined();
});

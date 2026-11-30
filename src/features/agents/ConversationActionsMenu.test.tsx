import { readTestProp } from "../../shared/lib/readTestProp.js";
import { dispatchTestEvent } from "../../shared/lib/dispatchTestEvent";
import { act, createRef } from "react";
import { create } from "react-test-renderer";
import type { ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConversationActionsMenu } from "./ConversationActionsMenu";
import type { ConversationAction } from "./ConversationActionsMenu";

let renderer: ReactTestRenderer;
const first = vi.fn();
const second = vi.fn();
const third = vi.fn();
const triggerRef = createRef<HTMLButtonElement>();
const actions: Array<ConversationAction> = [
  { id: "first", label: "First", onSelect: first },
  { id: "second", label: "Second", disabledReason: "Unavailable now", onSelect: second },
  { id: "third", label: "Third", onSelect: third },
];
function view(contextKey = "initial", disabled = false) {
  return (
    <ConversationActionsMenu
      label="Test actions"
      triggerIcon={null}
      actions={actions}
      contextKey={contextKey}
      disabled={disabled}
      triggerRef={triggerRef}
    >
      {(trigger) => <div>{trigger}</div>}
    </ConversationActionsMenu>
  );
}
const trigger = () => renderer.root.findByProps({ "aria-haspopup": "menu" });
const menu = () => renderer.root.findByProps({ role: "menu" });
const items = () => renderer.root.findAllByProps({ role: "menuitem" });
function key(value: string) {
  return { key: value, preventDefault: vi.fn(), stopPropagation: vi.fn() };
}
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  first.mockReset();
  second.mockReset();
  third.mockReset();
  await act(async () => {
    renderer = create(view());
  });
});
afterEach(async () => {
  await act(async () => renderer.unmount());
  vi.unstubAllGlobals();
});
it("supports a list of actions, disabled reasons and explicit selection without invoking on open", async () => {
  await act(async () => dispatchTestEvent(trigger(), "onClick"));
  expect(items()).toHaveLength(3);
  expect(trigger().props["aria-haspopup"]).toBe("menu");
  expect(first).not.toHaveBeenCalled();
  expect(items()[1].props["aria-disabled"]).toBe(true);
  expect(items()[1].props["aria-describedby"]).toBe(items()[1].findByType("small").props.id);
  await act(async () => dispatchTestEvent(items()[1], "onClick"));
  expect(items()).toHaveLength(3);
  expect(second).not.toHaveBeenCalled();
  await act(async () => dispatchTestEvent(items()[2], "onClick"));
  expect(third).toHaveBeenCalledOnce();
  expect(items()).toHaveLength(0);
});
it("opens at the first/last action and implements roving Arrow/Home/End keyboard navigation", async () => {
  const up = key("ArrowUp");
  await act(async () => dispatchTestEvent(trigger(), "onKeyDown", up));
  expect(up.preventDefault).toHaveBeenCalledOnce();
  expect(items().map((item) => readTestProp(item, "tabIndex"))).toEqual([-1, -1, 0]);
  await act(async () => dispatchTestEvent(menu(), "onKeyDown", key("ArrowDown")));
  expect(items().map((item) => readTestProp(item, "tabIndex"))).toEqual([0, -1, -1]);
  await act(async () => dispatchTestEvent(menu(), "onKeyDown", key("ArrowUp")));
  expect(items()[2].props.tabIndex).toBe(0);
  await act(async () => dispatchTestEvent(menu(), "onKeyDown", key("Home")));
  expect(items()[0].props.tabIndex).toBe(0);
  await act(async () => dispatchTestEvent(menu(), "onKeyDown", key("End")));
  expect(items()[2].props.tabIndex).toBe(0);
});
it.each(["Escape", "Tab"])("closes with %s without choosing an action", async (value) => {
  await act(async () => dispatchTestEvent(trigger(), "onClick"));
  const event = key(value);
  await act(async () => dispatchTestEvent(menu(), "onKeyDown", event));
  expect(items()).toHaveLength(0);
  expect(first).not.toHaveBeenCalled();
  if (value === "Escape") {
    expect(event.preventDefault).toHaveBeenCalledOnce();
  } else {
    expect(event.preventDefault).not.toHaveBeenCalled();
  }
});
it("synchronizes native light dismissal, context changes and a newly locked composer", async () => {
  await act(async () => dispatchTestEvent(trigger(), "onClick"));
  await act(async () => dispatchTestEvent(menu(), "onToggle", { newState: "closed" }));
  expect(items()).toHaveLength(0);
  await act(async () => dispatchTestEvent(trigger(), "onClick"));
  await act(async () => renderer.update(view("replacement")));
  expect(items()).toHaveLength(0);
  await act(async () => dispatchTestEvent(trigger(), "onClick"));
  await act(async () => renderer.update(view("replacement", true)));
  expect(items()).toHaveLength(0);
  expect(trigger().props.disabled).toBe(true);
  await act(async () => dispatchTestEvent(trigger(), "onClick"));
  expect(items()).toHaveLength(0);
});

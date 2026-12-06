import { act } from "react";
import { create } from "react-test-renderer";
import type { ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import { dispatchTestEvent } from "../../shared/lib/dispatchTestEvent";
import { ConversationDock } from "./ConversationDock";

it("resizes around the same chat without mounting its own composer or transcript", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => {
      renderer = create(
        <ConversationDock
          activity={{ message: "", warning: false }}
          board={{ disabled: false, preparing: false, withSavedBoard: vi.fn(), leave: vi.fn() }}
          renderConversation={() => <textarea aria-label="Shared composer" />}
        />,
      );
    });
    const input = renderer.root.findByType("textarea");
    await act(async () =>
      dispatchTestEvent(
        renderer.root.findByProps({ "aria-label": "Expand conversation" }),
        "onClick",
      ),
    );
    expect(renderer.root.findByType("textarea")).toBe(input);
  } finally {
    await act(async () => renderer.unmount());
    vi.unstubAllGlobals();
  }
});

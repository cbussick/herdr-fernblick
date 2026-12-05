import { dispatchTestEvent } from "../../shared/lib/dispatchTestEvent";
import { act } from "react";
import { create } from "react-test-renderer";
import type { ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatMessageText } from "./ChatMessageText";

describe("Markdown image loading", () => {
  let renderer: ReactTestRenderer | undefined;
  beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
  afterEach(async () => {
    if (renderer) {
      await act(async () => renderer!.unmount());
    }
    renderer = undefined;
    vi.unstubAllGlobals();
  });

  it.each([
    [
      "https://example.com/missing.png",
      "https://example.com/missing.png",
      "Image unavailable — Design",
    ],
    [
      "/tmp/missing.png",
      "/api/local-images?path=%2Ftmp%2Fmissing.png",
      "Image unavailable at “/tmp/missing.png”.",
    ],
  ])(
    "shows an unavailable fallback for %s and retries a changed URL",
    async (destination, src, fallback) => {
      await act(async () => {
        renderer = create(
          <ChatMessageText text={`Before ![Design](${destination}) after`} annotationSource="a1" />,
        );
      });
      await act(async () => dispatchTestEvent(renderer!.root.findByType("img"), "onError"));
      expect(renderer!.root.findAllByType("img")).toHaveLength(0);
      const link = renderer!.root.findByType("a");
      expect(link.props.href).toBe(src);
      expect(link.props["data-message-control"]).toBe(true);
      expect(link.findByType("span").children).toEqual([fallback]);
      await act(async () => {
        renderer!.update(
          <ChatMessageText
            text="Before ![Design](https://example.com/new.png) after"
            annotationSource="a1"
          />,
        );
      });
      expect(renderer!.root.findByType("img").props.src).toBe("https://example.com/new.png");
    },
  );
});

import { dispatchTestEvent } from "../../shared/lib/dispatchTestEvent";
import { act } from "react";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import { create } from "react-test-renderer";
import type { ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatMessageText } from "./ChatMessageText";

vi.mock("react-dom", () => ({ createPortal: (children: ReactNode) => children }));

const fixtureWindow = new Window();
function click(src?: string) {
  const target = fixtureWindow.document.createElement(src ? "img" : "a");
  if (src) {
    target.setAttribute("src", src);
  }
  return {
    button: 0,
    preventDefault: vi.fn(),
    target,
  };
}

describe("Markdown image previews", () => {
  let renderer: ReactTestRenderer;
  const opener = fixtureWindow.document.createElement("div");
  fixtureWindow.document.body.append(opener);
  const focusOpener = vi.spyOn(opener, "focus").mockImplementation(() => {});
  const dialog = {
    open: false,
    showModal: vi.fn(() => {
      dialog.open = true;
    }),
    close: vi.fn(() => {
      dialog.open = false;
    }),
  };
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("document", { body: {}, activeElement: opener });
    vi.clearAllMocks();
    dialog.open = false;
  });
  afterEach(async () => {
    await act(async () => renderer?.unmount());
    vi.unstubAllGlobals();
  });
  async function render(text: string) {
    await act(async () => {
      renderer = create(<ChatMessageText text={text} annotationSource="a1" />, {
        createNodeMock: (element) => (element.type === "dialog" ? dialog : null),
      });
    });
  }

  it.each([
    ["https://example.com/design.png", "https://example.com/design.png"],
    ["/tmp/design.png", "/api/local-images?path=%2Ftmp%2Fdesign.png"],
    ["/mnt/data/moth.svg", "/api/local-images?path=%2Fmnt%2Fdata%2Fmoth.svg"],
  ])("opens %s in the lightbox and restores focus on close", async (destination, src) => {
    await render(`![Design](${destination})`);
    expect(renderer.root.findAllByType("dialog")).toHaveLength(0);
    const event = click(src);
    await act(async () => dispatchTestEvent(renderer.root.findByType("a"), "onClick", event));
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(dialog.showModal).toHaveBeenCalledOnce();
    const modal = renderer.root.findByType("dialog");
    expect(modal.props["data-message-control"]).toBe(true);
    expect(modal.findByType("img").props.src).toBe(src);
    expect(modal.findByType("img").props.referrerPolicy).toBe("no-referrer");
    const link = modal.findByType("a");
    expect(link.children).toEqual(["Open link"]);
    expect(link.props.href).toBe(src);
    expect(link.props.target).toBe("_blank");
    expect(link.props.rel).toBe("noopener noreferrer");
    expect(link.props.onClick).toBeUndefined();
    await act(async () =>
      dispatchTestEvent(modal.findByProps({ "aria-label": "Close image preview" }), "onClick"),
    );
    await act(async () => dispatchTestEvent(modal, "onClose", { currentTarget: dialog }));
    expect(renderer.root.findAllByType("dialog")).toHaveLength(0);
    expect(focusOpener).toHaveBeenCalledOnce();
  });

  it("loads a labeled wiki image only on activation and explains a failed shorthand lookup", async () => {
    await render("[[/mnt/data/wordmarks/comparison|Artwork]]");
    expect(renderer.root.findAllByType("img")).toHaveLength(0);
    await act(async () => dispatchTestEvent(renderer.root.findByType("a"), "onClick", click()));
    const modal = renderer.root.findByType("dialog");
    const image = modal.findByType("img");
    expect(image.props.alt).toBe("Artwork");
    expect(image.props.src).toBe(
      "/api/local-images?path=%2Fmnt%2Fdata%2Fwordmarks%2Fcomparison&match=stem",
    );
    await act(async () => dispatchTestEvent(image, "onError"));
    expect(modal.findByType("p").children).toEqual([
      expect.stringContaining("exact image extension"),
    ]);
  });

  it("opens even unavailable images in the lightbox and keeps the external link after failure", async () => {
    await render("![Design](https://example.com/missing.png)");
    await act(async () => dispatchTestEvent(renderer.root.findByType("img"), "onError"));
    // Keyboard activation has no image target and still opens the first image.
    await act(async () => dispatchTestEvent(renderer.root.findByType("a"), "onClick", click()));
    const modal = renderer.root.findByType("dialog");
    await act(async () => dispatchTestEvent(modal.findByType("img"), "onError"));
    expect(modal.findByType("a").props.href).toBe("https://example.com/missing.png");
  });

  it("previews the clicked image inside a Markdown link without losing its destination", async () => {
    await render(
      "[![One](https://example.com/one.png) ![Two](https://example.com/two.png)](https://example.com/page)",
    );
    expect(renderer.root.findAllByType("a")).toHaveLength(1);
    await act(async () =>
      dispatchTestEvent(
        renderer.root.findByType("a"),
        "onClick",
        click("https://example.com/two.png"),
      ),
    );
    const modal = renderer.root.findByType("dialog");
    expect(modal.findByType("img").props.src).toBe("https://example.com/two.png");
    expect(modal.findByType("a").props.href).toBe("https://example.com/page");
  });

  it("preserves modified-click browser navigation", async () => {
    await render("![Design](https://example.com/design.png)");
    const event = { ...click(), ctrlKey: true };
    await act(async () => dispatchTestEvent(renderer.root.findByType("a"), "onClick", event));
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(renderer.root.findAllByType("dialog")).toHaveLength(0);
  });
});

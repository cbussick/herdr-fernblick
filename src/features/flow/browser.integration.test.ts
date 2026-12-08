import { createServer } from "node:http";
import type { Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { chromium } from "playwright";
import type { Browser, Page } from "playwright";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaults, edgeOptions, makeNode } from "./model";
import { makeInk } from "./ink";
import { exportFlowScene, fromDiagram, importFlowScene } from "./scene";
import { boardSceneSchema } from "../../../packages/pi-live-chat/boardProtocol";
import type { BoardScene } from "../../../packages/pi-live-chat/boardProtocol";
import {
  defaultPrimitiveProps,
  primitiveKinds,
} from "../../../packages/pi-live-chat/primitiveProtocol";
import type {} from "../../flow-board-render";
import type {} from "./editor.fixture";
let directory: string, server: Server, browser: Browser, page: Page, origin: string;
const empty: BoardScene = { engine: "react-flow", elements: [], files: {}, background: "#ffffff" };
const requests: Array<string> = [];
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "flow-ui-"));
  await build({
    configFile: false,
    logLevel: "silent",
    build: {
      outDir: directory,
      rolldownOptions: { input: ["flow-board-render.html", "src/features/flow/editor.test.html"] },
    },
  });
  server = createServer((req, res) => {
    void (async () => {
      try {
        const path = new URL(req.url ?? "/", "http://localhost").pathname;
        requests.push(path);
        const data = await readFile(join(directory, path));
        res.setHeader(
          "Content-Type",
          new Map([
            [".html", "text/html"],
            [".js", "text/javascript"],
            [".css", "text/css"],
            [".woff2", "font/woff2"],
          ]).get(extname(path)) ?? "application/octet-stream",
        );
        res.end(data);
      } catch {
        res.writeHead(404).end();
      }
    })();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("No address");
  }
  origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
}, 60_000);
afterAll(async () => {
  await browser?.close();
  if (server) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
  if (directory) {
    await rm(directory, { recursive: true, force: true });
  }
});
const loadEditor = async () => {
  await page.goto(`${origin}/src/features/flow/editor.test.html`);
  await page.waitForFunction(() => window.flowTest?.ready);
};
const placeOnCanvas = () =>
  page.getByTestId("placement-surface").click({ position: { x: 64, y: 220 } });
async function draw() {
  const box = await page.getByTestId("canvas").boundingBox();
  if (!box) {
    throw new Error("Canvas missing");
  }
  await page.mouse.move(box.x + 400, box.y + 220);
  await page.mouse.down();
  await page.mouse.move(box.x + 500, box.y + 270, { steps: 8 });
  await page.mouse.up();
}
describe("isolated production editor and DOM renderer", { timeout: 30_000 }, () => {
  it("uses the arrow cursor for Select and the grab cursor for Pan", async () => {
    await loadEditor();
    const pane = page.getByTestId("canvas").locator(".react-flow__pane");
    const cursor = () => pane.evaluate((element) => getComputedStyle(element).cursor);
    expect(await cursor()).toBe("default");
    await page.getByRole("button", { name: "Pan", exact: true }).click();
    expect(await cursor()).toBe("grab");
    await page.getByRole("button", { name: "Select", exact: true }).click();
    expect(await cursor()).toBe("default");
  });

  it("pastes a standalone, proportionally resizable image and exports it without card chrome", async () => {
    await loadEditor();
    const editor = page.getByTestId("flow-board-editor");
    const paste = (type: string, target = editor) =>
      target.evaluate((element, type) => {
        const clipboardData = new DataTransfer();
        if (type === "text/plain") {
          clipboardData.setData(type, "https://example.test/image.png");
        } else {
          const canvas = document.createElement("canvas");
          canvas.width = 320;
          canvas.height = 160;
          const paint = canvas.getContext("2d")!;
          paint.fillStyle = "red";
          paint.fillRect(0, 0, canvas.width, canvas.height);
          const png = atob(canvas.toDataURL("image/png").split(",")[1]);
          clipboardData.items.add(
            new File([Uint8Array.from(png, (c) => c.charCodeAt(0))], "clipboard", { type }),
          );
        }
        return !element.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
        );
      }, type);
    await page.getByRole("button", { name: "Add a component", exact: true }).click();
    const search = page.getByRole("textbox", { name: "Find a component" });
    expect(await paste("image/png", search)).toBe(false);
    await page.keyboard.press("Escape");
    await editor.focus();
    expect(await paste("text/plain")).toBe(false);
    expect(await paste("image/svg+xml")).toBe(true);
    await editor.getByText(/Choose a PNG/).waitFor();
    expect(await page.evaluate(() => window.flowTest.changes)).toHaveLength(0);

    expect(await paste("image/png")).toBe(true);
    await page.waitForFunction(() => window.flowTest.changes.length === 1);
    const scene = await page.evaluate(() => window.flowTest.changes[0]);
    expect(scene.elements).toHaveLength(1);
    const [image] = scene.elements;
    const [asset] = Object.values(scene.files);
    expect(image).toMatchObject({
      kind: "image",
      width: 320,
      height: 160,
      props: { imageId: asset.id },
    });
    expect(asset.mimeType).toBe("image/png");
    const component = page.getByTestId(`component-${image.id}`);
    await component.getByRole("img", { name: "Pasted image" }).waitFor();
    expect(await component.textContent()).toBe("");
    expect(await component.evaluate((el) => getComputedStyle(el).borderTopWidth)).toBe("0px");
    await page.keyboard.press("Control+z");
    await page.waitForFunction(() => window.flowTest.changes.at(-1)?.elements[0].isDeleted);
    expect(await page.evaluate(() => window.flowTest.changes.at(-1)?.files)).toEqual({});
    await page.keyboard.press("Control+Shift+z");
    await page.waitForFunction(() => window.flowTest.changes.length === 3);
    expect(await page.evaluate(() => window.flowTest.changes.at(-1)?.files)).toEqual(scene.files);

    await component.click();
    const handle = component.locator(".react-flow__resize-control.handle.bottom.right");
    await handle.waitFor();
    const box = (await handle.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2 + 20, { steps: 4 });
    await page.mouse.up();
    await page.waitForFunction(() => window.flowTest.changes.length === 4);
    const resized = await page.evaluate(() => window.flowTest.changes.at(-1)!);
    expect(resized.elements[0].width).toBeGreaterThan(image.width);
    expect(resized.elements[0].width / resized.elements[0].height).toBeCloseTo(2);

    await page.goto(`${origin}/flow-board-render.html`);
    await page.evaluate(
      (raw) => window.prepareFlowBoardScene(JSON.parse(raw)),
      JSON.stringify(resized),
    );
    const exported = page.locator(`[data-render-node="${image.id}"]`);
    await exported.getByRole("img", { name: "Pasted image" }).waitFor();
    expect(await exported.textContent()).toBe("");
    expect(await exported.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(
      "rgba(0, 0, 0, 0)",
    );
  });

  it("restores the grid pixels at the marquee origin after release", async () => {
    await loadEditor();
    const x = 400,
      y = 320;
    const originPatch = () =>
      page.screenshot({ clip: { x: x - 8, y: y - 8, width: 16, height: 16 } });
    await page.evaluate(() => document.fonts.ready);
    const grid = await originPatch();
    const marquee = page.locator(".react-flow__selection");
    const nextPaint = () =>
      page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          }),
      );
    await page.mouse.move(x, y);
    await page.mouse.down();
    try {
      // Paint the tiny dotted corner before expanding away from it.
      await page.mouse.move(x - 1, y - 1);
      await marquee.waitFor({ state: "visible" });
      await nextPaint();
      await page.mouse.move(x - 200, y - 70);
      await nextPaint();
    } finally {
      await page.mouse.up();
    }
    await marquee.waitFor({ state: "detached" });
    expect(await originPatch()).toEqual(grid);
  });

  it("box-selects intersecting nodes and Space-drags over the selection without moving it", async () => {
    await loadEditor();
    const scene = fromDiagram(
      {
        nodes: [
          makeNode("card", 220, 170, undefined, "left"),
          makeNode("card", 600, 170, undefined, "right"),
          makeNode("card", 750, 430, undefined, "outside"),
        ],
        edges: [{ ...edgeOptions, id: "between", source: "left", target: "right" }],
      },
      empty,
    );
    await page.evaluate((raw) => window.flowTest.setScene(JSON.parse(raw)), JSON.stringify(scene));
    const left = page.getByTestId("component-left"),
      right = page.getByTestId("component-right"),
      outside = page.getByTestId("component-outside");
    const a = (await left.boundingBox())!,
      b = (await right.boundingBox())!;
    const camera = () =>
      page.locator(".react-flow__viewport").evaluate((el) => getComputedStyle(el).transform);
    const initialCamera = await camera();
    await page.mouse.move(a.x - 20, a.y - 20);
    await page.mouse.down();
    await page.mouse.move(b.x + 15, b.y + b.height + 15, { steps: 6 });
    expect(await page.locator(".react-flow__selection").isVisible()).toBe(true);
    await page.mouse.up();
    expect(await camera()).toBe(initialCamera);
    expect(await page.getByText("2 selected", { exact: true }).isVisible()).toBe(true);
    expect(await page.locator(".react-flow__nodesselection-rect").isVisible()).toBe(true);
    expect(await left.getAttribute("data-selected")).toBe("true");
    expect(await right.getAttribute("data-selected")).toBe("true");
    expect(await outside.getAttribute("data-selected")).toBe("false");
    await page.keyboard.down("Space");
    try {
      await page.mouse.move(a.x + 30, a.y + 30);
      await page.mouse.down();
      await page.mouse.move(a.x + 120, a.y + 70, { steps: 6 });
      await page.mouse.up();
    } finally {
      await page.keyboard.up("Space");
    }
    expect(await camera()).not.toBe(initialCamera);
    expect(await left.getAttribute("data-selected")).toBe("true");
    const moved = (await left.boundingBox())!;
    expect(moved.x - a.x).toBeCloseTo(90);
    expect(moved.y - a.y).toBeCloseTo(40);
    expect(await right.getAttribute("data-selected")).toBe("true");
    expect(
      await page.getByRole("button", { name: "Select", exact: true }).getAttribute("aria-pressed"),
    ).toBe("true");
    const c = (await outside.boundingBox())!;
    await page.mouse.move(c.x - 16, c.y - 16);
    await page.mouse.down();
    await page.mouse.move(c.x + 15, c.y + 15, { steps: 3 });
    await page.mouse.up();
    expect(await left.getAttribute("data-selected")).toBe("false");
    expect(await outside.getAttribute("data-selected")).toBe("true");
    expect(await page.evaluate(() => window.flowTest.changes)).toHaveLength(0);
  });

  it("box-selects a single connected card without selecting its connection or leaving a group overlay", async () => {
    await loadEditor();
    const scene = fromDiagram(
      {
        nodes: [
          makeNode("card", 200, 160, undefined, "first"),
          makeNode("card", 710, 160, undefined, "second"),
        ],
        edges: [{ ...edgeOptions, id: "link", source: "first", target: "second" }],
      },
      empty,
    );
    await page.evaluate((raw) => window.flowTest.setScene(JSON.parse(raw)), JSON.stringify(scene));
    const card = page.getByTestId("component-first");
    const box = (await card.boundingBox())!;
    await page.mouse.move(box.x - 20, box.y - 20);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width + 10, box.y + box.height + 10, { steps: 5 });
    await page.mouse.up();
    const actions = page.getByLabel("Selection actions");
    expect(await actions.getByText("1 selected", { exact: true }).isVisible()).toBe(true);
    expect(await card.getAttribute("data-selected")).toBe("true");
    expect(await page.locator(".react-flow__edge.selected").count()).toBe(0);
    expect(
      await page
        .locator(".react-flow__selection, .react-flow__nodesselection-rect")
        .filter({ visible: true })
        .count(),
    ).toBe(0);
    expect(await page.locator(".react-flow__node.selected:focus").count()).toBe(1);
    // Selecting the connection itself must still offer its edit action.
    const other = (await page.getByTestId("component-second").boundingBox())!;
    await page.mouse.click((box.x + box.width + other.x) / 2, box.y + box.height / 2);
    expect(await actions.getByRole("button", { name: "Edit connection" }).isVisible()).toBe(true);
    expect(await page.evaluate(() => window.flowTest.changes)).toHaveLength(0);
  });

  // Opt-in frame timing, not a wall-clock CI gate. See README for the command.
  it.runIf(process.env.FERNBLICK_PAN_BENCH === "1")(
    "profiles zoomed pane dragging",
    async () => {
      await loadEditor();
      const nodes = Array.from({ length: 30 }, (_, i) =>
        makeNode(
          i % 3 ? "card" : "table",
          (i % 6) * 480,
          Math.floor(i / 6) * 320,
          undefined,
          `sample-${i}`,
        ),
      );
      const sample = fromDiagram(
        {
          nodes,
          edges: nodes.slice(0, 14).map((n, i) => ({
            ...edgeOptions,
            id: `link-${i}`,
            source: n.id,
            target: nodes[i + 1].id,
          })),
        },
        empty,
      );
      const scene = process.env.FERNBLICK_PAN_SCENE
        ? importFlowScene(await readFile(process.env.FERNBLICK_PAN_SCENE, "utf8"))
        : sample;
      await page.setViewportSize({ width: 2122, height: 1153 });
      const cdp = await page.context().newCDPSession(page);
      try {
        await page.evaluate(
          (raw) => window.flowTest.setScene(JSON.parse(raw)),
          JSON.stringify(scene),
        );
        await page.getByRole("button", { name: "Pan", exact: true }).click();
        await page.getByRole("button", { name: "Fit View", exact: true }).click();
        await page.evaluate(() => document.fonts.ready);
        const vp = page.locator(".react-flow__viewport");
        const camera = () =>
          vp.evaluate((el) => new DOMMatrixReadOnly(getComputedStyle(el).transform).a);
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
        for (const zoom of [0.66, 0.88, 1.7]) {
          await page.mouse.move(1060, 600);
          await page.mouse.wheel(0, -Math.log2(zoom / (await camera())) / 0.002);
          await expect.poll(camera).toBeCloseTo(zoom, 1);
          const samples = [];
          for (const direction of [1, -1, 1, -1]) {
            await page.mouse.move(1060, 600);
            const sample = await vp.evaluateHandle((view) => {
              const originX = () => view.getBoundingClientRect().left;
              const start = originX();
              const moves = [performance.now()];
              let lastX = start,
                frame = 0;
              const tick = (t: number) => {
                const x = originX();
                if (Math.abs(x - lastX) > 0.01) {
                  moves.push(t);
                  lastX = x;
                }
                frame = requestAnimationFrame(tick);
              };
              frame = requestAnimationFrame(tick);
              return () => {
                cancelAnimationFrame(frame);
                const gaps = moves.slice(1).map((t, i) => t - moves[i]);
                return {
                  dx: originX() - start,
                  positions: gaps.length,
                  p95Ms: Math.round(gaps.toSorted((a, b) => a - b)[Math.floor(gaps.length * 0.95)]),
                  motionGapsOver20Ms: gaps.filter((ms) => ms > 20).length,
                };
              };
            });
            try {
              await page.mouse.down();
              // Send real browser input at 60 Hz, independently of how fast the
              // renderer acknowledges it. DOM dispatch skips browser hit testing.
              const pending = [];
              const started = performance.now();
              for (let i = 1; i <= 60; i++) {
                pending.push(
                  cdp.send("Input.dispatchMouseEvent", {
                    type: "mouseMoved",
                    button: "left",
                    buttons: 1,
                    x: 1060 + direction * i * 14,
                    y: 600 + direction * i * 4,
                  }),
                );
                await delay(Math.max(0, started + i * (1000 / 60) - performance.now()));
              }
              await Promise.all(pending);
            } finally {
              await page.mouse.up();
            }
            const result = await sample.evaluate((finish) => finish());
            await sample.dispose();
            expect(Math.abs(result.dx - direction * 840)).toBeLessThan(1);
            expect(await page.evaluate(() => window.flowTest.changes.length)).toBe(0);
            samples.push(result);
          }
          process.stdout.write(`${JSON.stringify({ zoom, samples })}\n`);
        }
      } finally {
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
        await cdp.detach();
        await page.setViewportSize({ width: 1280, height: 900 });
      }
    },
    90_000,
  );

  it.each(["Pan", "Select"])(
    "scrolls full-detail content during a %s pane drag without hit-testing the scene",
    async (tool) => {
      await loadEditor();
      const scene = fromDiagram(
        { nodes: [makeNode("card", 100, 100, defaults("card"), "anchor")], edges: [] },
        empty,
      );
      await page.evaluate(
        (raw) => window.flowTest.setScene(JSON.parse(raw)),
        JSON.stringify(scene),
      );
      const card = page.getByTestId("component-anchor");
      await card.waitFor();
      await page.getByRole("button", { name: "Fit View", exact: true }).click();
      await page.getByRole("button", { name: tool, exact: true }).click();
      if (tool === "Select") {
        await page.keyboard.down("Space");
      }
      const pane = page.locator(".react-flow__pane");
      const pose = () =>
        pane.evaluate((el) => ({
          x: el.scrollLeft,
          y: el.scrollTop,
          transform: getComputedStyle(el.querySelector(".react-flow__viewport")!).transform,
        }));
      await page.mouse.move(100, 240);
      await page.mouse.down();
      await page.mouse.move(130, 250, { steps: 2 });
      const before = await pose();
      const box = await card.boundingBox();
      await page.mouse.move(230, 300, { steps: 10 });
      const moved = await pose();
      const after = await card.boundingBox();
      const hitAtCard = () =>
        card.evaluate((el) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          const target = document.elementFromPoint(x + width / 2, y + height / 2);
          return { pane: target?.matches(".react-flow__pane"), card: el.contains(target) };
        });
      // A real drag crosses SVG and HTML, not just a stream of synthetic pane events.
      expect(await hitAtCard()).toEqual({ pane: true, card: false });
      await page.mouse.up();
      expect(moved.x - before.x).toBe(-100);
      expect(moved.y - before.y).toBe(-50);
      expect(moved.transform).toBe(before.transform);
      expect(after!.x - box!.x).toBeCloseTo(100);
      expect(after!.y - box!.y).toBeCloseTo(50);
      if (tool === "Select") {
        await page.keyboard.up("Space");
      }
      await page.getByRole("button", { name: "Select", exact: true }).click();
      expect((await pose()).x).toBe(0);
      expect(await hitAtCard()).toEqual({ pane: false, card: true });
      expect((await card.boundingBox())!.x).toBeCloseTo(after!.x, 0);
      expect(await page.evaluate(() => window.flowTest.changes.length)).toBe(0);
    },
  );

  it.each(["Pan", "Select"])(
    "touch-pans in %s and restores its exact camera on release",
    async (tool) => {
      const touch = await browser.newContext({
        hasTouch: true,
        viewport: { width: 1024, height: 768 },
      });
      try {
        const p = await touch.newPage();
        await p.goto(`${origin}/src/features/flow/editor.test.html`);
        await p.waitForFunction(() => window.flowTest?.ready);
        const scene = fromDiagram(
          { nodes: [makeNode("card", 0, 0, defaults("card"), "touch-card")], edges: [] },
          empty,
        );
        await p.evaluate((raw) => window.flowTest.setScene(JSON.parse(raw)), JSON.stringify(scene));
        await p.getByRole("button", { name: tool, exact: true }).click();
        const card = p.getByTestId("component-touch-card");
        const box = await card.boundingBox();
        const cdp = await touch.newCDPSession(p);
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x: 510, y: 400 }],
        });
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x: 385, y: 325 }],
        });
        await expect.poll(() => p.locator("[data-scroll-camera]").count()).toBe(1);
        expect((await card.boundingBox())!.x - box!.x).toBeCloseTo(-125, 0);
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await expect.poll(() => p.locator("[data-scroll-camera]").count()).toBe(0);
        expect((await card.boundingBox())!.y - box!.y).toBeCloseTo(-75, 0);
        expect(await p.evaluate(() => window.flowTest.changes.length)).toBe(0);
      } finally {
        await touch.close();
      }
    },
  );

  it("groups zoom and fit beside the minimap and keeps them reachable without the map", async () => {
    await loadEditor();
    const nav = page.getByRole("group", { name: "Canvas navigation" });
    const map = page.getByTestId("board-minimap");
    const fit = nav.getByRole("button", { name: "Fit View" });
    const zoomIn = nav.getByRole("button", { name: "Zoom In" });
    const zoomOut = nav.getByRole("button", { name: "Zoom Out" });
    const expectCornerSpacing = async () => {
      const canvas = (await page.getByTestId("canvas").boundingBox())!;
      const group = (await nav.boundingBox())!;
      const right = canvas.x + canvas.width - (group.x + group.width);
      const bottom = canvas.y + canvas.height - (group.y + group.height);
      expect(right).toBeCloseTo(15, 0);
      expect(bottom).toBeCloseTo(right, 0);
    };
    await expectCornerSpacing();
    const desktopMap = (await map.boundingBox())!,
      icons = (await fit.boundingBox())!;
    expect(desktopMap.x - (icons.x + icons.width)).toBeCloseTo(12, 0);
    expect(desktopMap.y + desktopMap.height).toBeCloseTo(icons.y + icons.height, 0);
    expect(await page.getByRole("button", { name: /^fit/i }).count()).toBe(1);
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await map.isVisible()).toBe(false);
      await expectCornerSpacing();
      await page.getByRole("button", { name: "Draw", exact: true }).click();
      await zoomIn.click();
      await zoomOut.click();
      await fit.click();
      expect(await page.evaluate(() => window.flowTest.changes.length)).toBe(0);
    } finally {
      await page.setViewportSize({ width: 1280, height: 900 });
    }
  });

  it("keeps the minimap live, pannable and zoomable without publishing camera changes", async () => {
    await loadEditor();
    const scene = fromDiagram(
      {
        nodes: [makeNode("card", 0, 0, { ...defaults("card"), color: "#cc2244" }, "map-card")],
        edges: [],
      },
      empty,
    );
    await page.evaluate((raw) => window.flowTest.setScene(JSON.parse(raw)), JSON.stringify(scene));
    const map = page.getByRole("img", { name: "Mini Map" });
    const preview = () =>
      map.evaluate((el) => {
        const canvas = el.closest("canvas");
        if (!canvas) {
          throw new Error("Expected a minimap canvas");
        }
        const pixels = canvas
          .getContext("2d")!
          .getImageData(0, 0, canvas.width, canvas.height).data;
        // The fixture's only node is red; the outline is opaque and the tint translucent.
        let card = false,
          outline = false,
          clear = false;
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i + 3] === 0) {
            clear = true;
          } else if (pixels[i + 3] > 230) {
            if (pixels[i] > pixels[i + 1] + 20) {
              card = true;
            } else {
              outline = true;
            }
          }
        }
        return { card, outline, clear, shadedCorner: pixels[3] > 0 };
      });
    const fitted = { card: true, outline: false, clear: true, shadedCorner: false };
    await expect.poll(preview).toEqual(fitted);
    const box = await map.boundingBox();
    if (!box) {
      throw new Error("Missing minimap");
    }
    const camera = () =>
      page.locator(".react-flow__viewport").evaluate((el) => {
        const matrix = new DOMMatrixReadOnly(getComputedStyle(el).transform);
        return { x: matrix.e, zoom: matrix.a };
      });
    const before = await camera();
    await page.mouse.move(box.x + 50, box.y + 60);
    await page.mouse.down();
    await page.mouse.move(box.x + 80, box.y + 75, { steps: 6 });
    await page.mouse.up();
    await expect.poll(async () => (await camera()).x).toBeLessThan(before.x);
    await expect.poll(preview).toEqual({ ...fitted, outline: true, shadedCorner: true });
    await page.mouse.wheel(0, 180);
    await expect.poll(async () => (await camera()).zoom).toBeLessThan(before.zoom);
    await page.getByRole("button", { name: "Fit View" }).click();
    await expect.poll(preview).toEqual(fitted);
    await page.evaluate((raw) => window.flowTest.setScene(JSON.parse(raw)), JSON.stringify(empty));
    await expect.poll(preview).toEqual({ ...fitted, card: false });
    expect(await page.evaluate(() => window.flowTest.changes.length)).toBe(0);
  });

  it("shows pen settings only for Draw and preserves them across tool changes", async () => {
    await loadEditor();
    const settings = page.getByRole("group", { name: "Freehand pen settings" });
    expect(await settings.count()).toBe(0);
    await page.getByRole("button", { name: "Draw", exact: true }).click();
    expect(await settings.isVisible()).toBe(true);
    await page.getByLabel("Pen color", { exact: true }).fill("#22cc44");
    await page.getByLabel("Pen width", { exact: true }).selectOption("10");
    for (const name of ["Select", "Eraser", "Pan"]) {
      await page.getByRole("button", { name, exact: true }).click();
      expect(await settings.count()).toBe(0);
    }
    await page.getByRole("button", { name: "Draw", exact: true }).click();
    expect(await page.getByLabel("Pen color", { exact: true }).inputValue()).toBe("#22cc44");
    expect(await page.getByLabel("Pen width", { exact: true }).inputValue()).toBe("10");
  });

  it("edits/cancels components, reports change before idle, clears undo on external generation and honors lock", async () => {
    await loadEditor();
    await page.getByRole("button", { name: "Add a component", exact: true }).click();
    await page.getByRole("button", { name: "Add Card", exact: true }).click();
    await page.getByLabel("Title", { exact: true }).fill("Cancelled");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    expect(await page.evaluate(() => window.flowTest.changes.length)).toBe(0);
    await page.getByRole("button", { name: "Add a component", exact: true }).click();
    await page.getByRole("button", { name: "Add Card", exact: true }).click();
    await page.getByLabel("Title", { exact: true }).fill("Production card");
    await page.getByRole("button", { name: "Place on canvas", exact: true }).click();
    await placeOnCanvas();
    await page.waitForFunction(() => window.flowTest.changes.length === 1);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );
    expect(await page.evaluate(() => window.flowTest.events.at(-1))).toBe("idle");
    expect(await page.locator('dialog[data-ui="flow-component-editor"][open]').count()).toBe(0);
    await page.getByRole("button", { name: "Draw", exact: true }).click();
    await draw();
    await page.waitForFunction(() =>
      window.flowTest.changes.at(-1)?.elements.some((e) => e.type === "ink"),
    );
    const events = await page.evaluate(() => window.flowTest.events);
    expect(events.lastIndexOf("change")).toBeLessThan(events.lastIndexOf("idle"));
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await page.waitForFunction(() =>
      window.flowTest.changes.at(-1)?.elements.some((e) => e.type === "ink" && e.isDeleted),
    );
    await page.getByRole("button", { name: "Redo", exact: true }).click();
    const count = await page.evaluate(() => window.flowTest.changes.length);
    await page.evaluate((raw) => window.flowTest.setScene(JSON.parse(raw)), JSON.stringify(empty));
    await page.waitForTimeout(150);
    expect(await page.evaluate(() => window.flowTest.changes.length)).toBe(count);
    expect(await page.getByRole("button", { name: "Undo", exact: true }).isDisabled()).toBe(true);
    await page.evaluate(() => window.flowTest.setLocked(true));
    expect(
      await page.getByRole("button", { name: "Add a component", exact: true }).isDisabled(),
    ).toBe(true);
    expect(await page.getByRole("button", { name: "Draw", exact: true }).isDisabled()).toBe(true);
    expect(await page.evaluate(() => window.flowTest.errors)).toEqual([]);
  });
  it("previews the configured card at the pointer and places it once on a zoomed, panned canvas", async () => {
    await loadEditor();
    await page.getByRole("button", { name: "Zoom In", exact: true }).click();
    await page.getByRole("button", { name: "Pan", exact: true }).click();
    await page.mouse.move(230, 220);
    await page.mouse.down();
    await page.mouse.move(330, 280, { steps: 5 });
    await page.mouse.up();
    await page.getByRole("button", { name: "Add a component", exact: true }).click();
    await page.getByRole("button", { name: "Add Card", exact: true }).click();
    await page.getByLabel("Title", { exact: true }).fill("Wireframe");
    await page.getByRole("button", { name: "Place on canvas" }).click();
    const ghost = page.getByTestId("placement-ghost");
    for (const [x, y] of [
      [245, 325],
      [420, 355],
    ]) {
      await page.mouse.move(x, y);
      await expect.poll(async () => (await ghost.boundingBox())?.x).toBeCloseTo(x, 0);
      expect((await ghost.boundingBox())?.y).toBeCloseTo(y, 0);
    }
    expect(await ghost.textContent()).toContain("Wireframe");
    expect(await page.evaluate(() => window.flowTest.changes)).toHaveLength(0);
    const preview = await ghost.boundingBox();
    await page.mouse.click(420, 355);
    await ghost.waitFor({ state: "detached" });
    const card = page.locator('[data-testid^="component-flow-"]');
    const placed = await card.boundingBox();
    for (const key of ["x", "y", "width", "height"] as const) {
      expect(placed![key]).toBeCloseTo(preview![key], 0);
    }
    expect(await page.evaluate(() => window.flowTest.changes)).toHaveLength(1);
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await card.waitFor({ state: "detached" });
  });

  it("cancels provisional placement without publishing and supports keyboard placement", async () => {
    await loadEditor();
    const trigger = page.getByRole("button", { name: "Add a component", exact: true });
    const surface = page.getByTestId("placement-surface");
    const begin = async () => {
      await trigger.click();
      await page.getByRole("button", { name: "Add Text" }).click();
      await surface.waitFor();
    };
    await begin();
    await surface.press("Escape");
    expect(await trigger.evaluate((el) => el === document.activeElement)).toBe(true);
    await begin();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await begin();
    await page.evaluate(() => window.flowTest.setLocked(true));
    await surface.waitFor({ state: "detached" });
    await page.evaluate(() => window.flowTest.setLocked(false));
    await begin();
    await page.evaluate((raw) => window.flowTest.setScene(JSON.parse(raw)), JSON.stringify(empty));
    await surface.waitFor({ state: "detached" });
    await begin();
    await page.mouse.move(420, 355);
    await surface.press("ArrowRight");
    await surface.press("Enter");
    const input = page.getByRole("textbox", { name: "Board text" });
    expect((await input.boundingBox())?.x).toBeCloseTo(430, 0);
    expect(await page.evaluate(() => window.flowTest.changes)).toHaveLength(0);
  });

  it("uses boundary-relative coordinates when placing inside a selected boundary", async () => {
    await loadEditor();
    const scene = fromDiagram(
      { nodes: [makeNode("boundary", 80, 90, defaults("boundary"), "group")], edges: [] },
      empty,
    );
    await page.evaluate((raw) => window.flowTest.setScene(JSON.parse(raw)), JSON.stringify(scene));
    await page.getByTestId("component-group").click({ position: { x: 120, y: 180 } });
    await page.getByRole("button", { name: "Add a component", exact: true }).click();
    await page.getByRole("button", { name: "Add Card", exact: true }).click();
    await page.getByRole("button", { name: "Place on canvas" }).click();
    const group = (await page.getByTestId("component-group").boundingBox())!;
    await page.mouse.click(320, 360);
    const child = await page.evaluate(() =>
      window.flowTest.changes.at(-1)?.elements.find((e) => e.id !== "group"),
    );
    expect(child?.parentId).toBe("group");
    expect(child?.x).toBeCloseTo(320 - group.x, 0);
    expect(child?.y).toBeCloseTo(360 - group.y, 0);
  });

  it("places a card at the first touch tap, without requiring hover", async () => {
    const touch = await browser.newContext({
      hasTouch: true,
      viewport: { width: 390, height: 844 },
    });
    try {
      const p = await touch.newPage();
      await p.goto(`${origin}/src/features/flow/editor.test.html`);
      await p.waitForFunction(() => window.flowTest?.ready);
      await p.getByRole("button", { name: "Add a component", exact: true }).tap();
      await p.getByRole("button", { name: "Add Card", exact: true }).tap();
      await p.getByRole("button", { name: "Place on canvas" }).tap();
      expect(await p.evaluate(() => window.flowTest.changes)).toHaveLength(0);
      await p.touchscreen.tap(35, 265);
      const box = await p.locator('[data-testid^="component-flow-"]').boundingBox();
      expect(box?.x).toBeCloseTo(35, 0);
      expect(box?.y).toBeCloseTo(265, 0);
      expect(await p.evaluate(() => window.flowTest.changes)).toHaveLength(1);
    } finally {
      await touch.close();
    }
  });

  it("discards open drafts on lock and incoming generations without publishing them", async () => {
    await loadEditor();
    const openDraft = async () => {
      await page.getByRole("button", { name: "Add a component", exact: true }).click();
      await page.getByRole("button", { name: "Add Card", exact: true }).click();
      await page.getByLabel("Title", { exact: true }).fill("Unsaved draft");
    };
    await openDraft();
    await page.evaluate(() => window.flowTest.setLocked(true));
    await page.waitForFunction(
      () => !document.querySelector('dialog[data-ui="flow-component-editor"][open]'),
    );
    await page.evaluate(() => window.flowTest.setLocked(false));
    expect(await page.locator('dialog[data-ui="flow-component-editor"][open]').count()).toBe(0);
    await openDraft();
    await page.evaluate((raw) => window.flowTest.setScene(JSON.parse(raw)), JSON.stringify(empty));
    await page.waitForFunction(
      () => !document.querySelector('dialog[data-ui="flow-component-editor"][open]'),
    );
    expect(await page.evaluate(() => window.flowTest.changes)).toEqual([]);
    expect(await page.evaluate(() => window.flowTest.errors)).toEqual([]);
  });
  it("writes plain multiline text on canvas and edits it as one undoable primitive", async () => {
    await loadEditor();
    await page.getByRole("button", { name: "Add a component", exact: true }).click();
    await page.getByLabel("Find a component").fill("heading");
    await page.getByRole("button", { name: "Add Text", exact: true }).click();
    await placeOnCanvas();
    const input = page.getByRole("textbox", { name: "Board text" });
    expect(await input.evaluate((el) => el === document.activeElement)).toBe(true);
    await page.keyboard.type("Plan");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Next steps");
    expect(await page.evaluate(() => window.flowTest.changes)).toHaveLength(0);
    await input.press("Control+Enter");
    const label = page.getByRole("img", { name: "Plan Next steps" });
    await label.waitFor();
    const original = await page.evaluate(() => window.flowTest.changes.at(-1)?.elements[0]);
    expect(original).toMatchObject({
      type: "primitive",
      kind: "text",
      props: { text: "Plan\nNext steps" },
    });
    await label.dblclick();
    await input.fill("Discard me");
    await input.press("Escape");
    expect(await label.isVisible()).toBe(true);
    expect(await page.evaluate(() => window.flowTest.changes)).toHaveLength(1);
    await label.dblclick();
    await input.fill("Edited");
    await page.getByTestId("canvas").click({ position: { x: 290, y: 400 } });
    expect(await page.evaluate(() => window.flowTest.changes.at(-1)?.elements[0])).toMatchObject({
      id: original?.id,
      version: 2,
      props: { text: "Edited" },
    });
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await label.waitFor();
    expect(await page.evaluate(() => window.flowTest.errors)).toEqual([]);
  });

  it("edits imported normalized text without changing its geometry or styling", async () => {
    await loadEditor();
    const props = { ...defaultPrimitiveProps(), text: "Existing", fontSize: 23, fill: "#226688" };
    const element = {
      id: "old-text",
      type: "primitive",
      kind: "text",
      x: 150,
      y: 200,
      width: 240,
      height: 100,
      version: 1,
      props,
    };
    await page.evaluate(
      (raw) => window.flowTest.setScene(JSON.parse(raw)),
      JSON.stringify({ ...empty, elements: [element] }),
    );
    await page.getByRole("img", { name: "Existing" }).dblclick();
    const input = page.getByRole("textbox", { name: "Board text" });
    await input.fill("New label");
    await input.press("Control+Enter");
    expect(await page.evaluate(() => window.flowTest.changes.at(-1)?.elements[0])).toEqual({
      ...element,
      version: 2,
      props: { ...props, text: "New label" },
    });
  });

  it("discards unsaved text when blank, locked, or replaced by another generation", async () => {
    await loadEditor();
    const add = async () => {
      await page.getByRole("button", { name: "Add a component", exact: true }).click();
      await page.getByRole("button", { name: "Add Text", exact: true }).click();
      await placeOnCanvas();
    };
    const input = page.getByRole("textbox", { name: "Board text" });
    await add();
    await input.press("Control+Enter");
    await add();
    await input.fill("Unpublished draft");
    await page.evaluate(() => window.flowTest.setLocked(true));
    await input.waitFor({ state: "detached" });
    await page.evaluate(() => window.flowTest.setLocked(false));
    await add();
    await input.fill("Obsolete draft");
    await page.evaluate((raw) => window.flowTest.setScene(JSON.parse(raw)), JSON.stringify(empty));
    await input.waitFor({ state: "detached" });
    expect(await page.evaluate(() => window.flowTest.changes)).toHaveLength(0);
  });

  it("returns from a new component to the picker without changing the board", async () => {
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await loadEditor();
      const trigger = page.getByRole("button", { name: "Add a component", exact: true });
      const picker = page.getByRole("dialog", { name: "Add a component", exact: true });
      await trigger.click();
      await picker.getByRole("button", { name: "Add Boundary", exact: true }).click();
      const boundary = page.getByRole("dialog", { name: "Add Boundary", exact: true });
      await boundary.getByLabel("Label", { exact: true }).fill("Discarded boundary");
      await boundary.getByRole("button", { name: "Back", exact: true }).click();
      await picker.waitFor();
      expect(await boundary.count()).toBe(0);
      expect(await page.evaluate(() => window.flowTest.changes.length)).toBe(0);
      expect(await page.evaluate(() => window.flowTest.events.at(-1))).toBe("active");
      await picker.getByRole("button", { name: "Add Card", exact: true }).click();
      const card = page.getByRole("dialog", { name: "Add Card", exact: true });
      await card.getByLabel("Title", { exact: true }).fill("Different component");
      await card.getByRole("button", { name: "Place on canvas", exact: true }).click();
      await placeOnCanvas();
      await page.waitForFunction(() => window.flowTest.changes.length === 1);
      await page.getByText("Different component", { exact: true }).dblclick();
      const edit = page.getByRole("dialog", { name: "Edit Card", exact: true });
      await edit.waitFor();
      expect(await edit.getByRole("button", { name: "Back", exact: true }).count()).toBe(0);
      await edit.getByRole("button", { name: "Cancel", exact: true }).click();
    }
  });
  it("uses the searchable toolbar picker at both mobile and desktop widths", async () => {
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await loadEditor();
      const library = page.getByRole("complementary", { name: "Component library" });
      const trigger = page.getByRole("button", { name: "Add a component", exact: true });
      expect(await library.isVisible()).toBe(false);
      expect(await trigger.isVisible()).toBe(true);
      await trigger.click();
      const picker = page.getByRole("dialog", { name: "Add a component", exact: true });
      await picker.waitFor();
      expect(await page.evaluate(() => window.flowTest.events.at(-1))).toBe("active");
      await picker.getByLabel("Find a component").fill("card");
      expect(await picker.getByRole("button", { name: "Add Card", exact: true }).count()).toBe(1);
      expect(await picker.getByRole("button", { name: "Add Boundary", exact: true }).count()).toBe(
        0,
      );
      await page.keyboard.press("Escape");
      expect(await picker.count()).toBe(0);
      expect(await page.evaluate(() => window.flowTest.changes.length)).toBe(0);
      expect(await trigger.evaluate((element) => element === document.activeElement)).toBe(true);
      await trigger.click();
      await picker.getByRole("button", { name: "Add Card", exact: true }).click();
      const editor = page.getByRole("dialog", { name: "Add Card", exact: true });
      await editor.getByLabel("Title", { exact: true }).fill("Mobile card");
      await editor.getByRole("button", { name: "Place on canvas", exact: true }).click();
      await placeOnCanvas();
      await page.waitForFunction(() => window.flowTest.changes.length === 1);
      expect(await page.getByText("Mobile card", { exact: true }).count()).toBe(1);
      await trigger.click();
      await page.evaluate(() => window.flowTest.setLocked(true));
      await picker.waitFor({ state: "detached" });
      expect(await trigger.isDisabled()).toBe(true);
      await page.setViewportSize({ width: 1280, height: 900 });
      expect(await library.count()).toBe(0);
      expect(await trigger.isVisible()).toBe(true);
    } finally {
      await page.setViewportSize({ width: 1280, height: 900 });
    }
  });
  it("undoes a component drag as one local edit and redoes it without changing another component", async () => {
    await loadEditor();
    const first = fromDiagram(
      {
        nodes: [
          makeNode("card", 100, 100, defaults("card"), "movable"),
          makeNode("comment", 600, 100, defaults("comment"), "untouched"),
        ],
        edges: [],
      },
      empty,
    );
    await page.evaluate((raw) => window.flowTest.setScene(JSON.parse(raw)), JSON.stringify(first));
    const node = page.getByTestId("component-movable");
    await node.waitFor();
    expect(await node.evaluate((element) => getComputedStyle(element).cursor)).toBe("default");
    const box = await node.boundingBox();
    if (!box) {
      throw new Error("Missing component");
    }
    await page.mouse.move(box.x + box.width / 2, box.y + 25);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 110, box.y + 95, { steps: 12 });
    expect((await node.boundingBox())?.x).toBeGreaterThan(box.x);
    expect(await page.evaluate(() => window.flowTest.changes.length)).toBe(0);
    await page.mouse.up();
    await page.waitForFunction(() => window.flowTest.events.at(-1) === "idle");
    expect(await page.evaluate(() => window.flowTest.changes.length)).toBe(1);
    const moved = await page.evaluate(
      () => window.flowTest.changes.at(-1)!.elements.find((e) => e.id === "movable")!,
    );
    expect(await page.getByRole("button", { name: "Undo", exact: true }).isEnabled()).toBe(true);
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await page.waitForTimeout(150);
    const restored = await page.evaluate(() => window.flowTest.changes.at(-1)!);
    expect(restored.elements.find((e) => e.id === "movable")).toMatchObject({ x: 100, y: 100 });
    expect(restored.elements.find((e) => e.id === "untouched")).toEqual(
      first.elements.find((e) => e.id === "untouched"),
    );
    expect(await page.getByRole("button", { name: "Undo", exact: true }).isDisabled()).toBe(true);
    await page.keyboard.press("Control+Shift+Z");
    await expect
      .poll(() =>
        page.evaluate(
          () => window.flowTest.changes.at(-1)?.elements.find((e) => e.id === "movable")?.x,
        ),
      )
      .toBe(moved.x);
    expect(await page.evaluate(() => window.flowTest.errors)).toEqual([]);
  });

  it("publishes an interrupted drag before reporting idle on blur", async () => {
    await loadEditor();
    const scene = fromDiagram(
      { nodes: [makeNode("card", 200, 200, defaults("card"), "drag")], edges: [] },
      empty,
    );
    await page.evaluate((raw) => window.flowTest.setScene(JSON.parse(raw)), JSON.stringify(scene));
    const box = await page.getByTestId("component-drag").boundingBox();
    if (!box) {
      throw new Error("Missing drag target");
    }
    await page.mouse.move(box.x + box.width / 2, box.y + 30);
    await page.mouse.down();
    try {
      await page.mouse.move(box.x + box.width / 2 + 90, box.y + 50, { steps: 6 });
      expect(await page.evaluate(() => window.flowTest.changes.length)).toBe(0);
      await page.evaluate(() => window.dispatchEvent(new Event("blur")));
      await page.waitForFunction(() => window.flowTest.events.at(-1) === "idle");
      const changes = await page.evaluate(() => window.flowTest.changes);
      expect(changes).toHaveLength(1);
      expect(changes[0].elements[0].x).toBeGreaterThan(200);
    } finally {
      await page.mouse.up();
    }
  });

  it("mounts only nearby elements on a large board without removing distant tables from edits", async () => {
    await loadEditor();
    const tables = Array.from({ length: 84 }, (_, i) =>
      makeNode("table", 480 * i, 0, defaults("table"), `table-${i}`),
    );
    const scene = fromDiagram({ nodes: tables, edges: [] }, empty);
    await page.evaluate((raw) => window.flowTest.setScene(JSON.parse(raw)), JSON.stringify(scene));
    const mounted = page.locator('[data-kind="table"]');
    await page.waitForFunction(() => {
      const count = document.querySelectorAll('[data-kind="table"]').length;
      return count > 0 && count < 50;
    });
    const mountedIds = () =>
      mounted.evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-testid")));
    const before = await mountedIds();
    await page.mouse.move(1040, 320);
    await page.mouse.down({ button: "middle" });
    await page.mouse.move(260, 320, { steps: 12 });
    await page.mouse.up({ button: "middle" });
    await expect
      .poll(async () => (await mountedIds()).some((id) => !before.includes(id)))
      .toBe(true);
    expect(await page.evaluate(() => window.flowTest.changes.length)).toBe(0);
    // Delete a visible node. A culled node must not be mistaken for a deletion.
    await mounted.nth(Math.floor((await mounted.count()) / 2)).click({ position: { x: 8, y: 4 } });
    await page.keyboard.press("Delete");
    await page.waitForFunction(() => window.flowTest.changes.length > 0);
    const elements = await page.evaluate(() => window.flowTest.changes.at(-1)!.elements);
    expect(elements).toHaveLength(tables.length);
    expect(elements.filter((e) => e.isDeleted)).toHaveLength(1);
  });

  it("reveals one edge and drops on distinct quarter points at different zooms", async () => {
    await loadEditor();
    const scene = fromDiagram(
      {
        nodes: [
          makeNode("card", 0, 0, undefined, "source"),
          makeNode("card", 520, 0, undefined, "target"),
        ],
        edges: [],
      },
      empty,
    );
    await page.evaluate((raw) => window.flowTest.setScene(JSON.parse(raw)), JSON.stringify(scene));
    await page.getByRole("button", { name: "Fit View", exact: true }).click();
    const source = page.getByTestId("component-source"),
      target = page.getByTestId("component-target");
    const box = async (loc: typeof source) => {
      const b = await loc.boundingBox();
      if (!b) {
        throw new Error("Expected a mounted component");
      }
      return b;
    };
    const slot = (id: string) => target.locator(`[data-handleid="${id}"]`);
    let firstWidth = 0;
    for (const suffix of [25, 75]) {
      if (suffix === 75) {
        await page.getByRole("button", { name: "Zoom Out", exact: true }).click();
        await expect.poll(async () => (await box(source)).width).toBeLessThan(firstWidth * 0.9);
      }
      const a = await box(source),
        b = await box(target);
      firstWidth = a.width;
      const sx = a.x + a.width,
        sy = a.y + (a.height * suffix) / 100;
      const ty = b.y + (b.height * suffix) / 100;
      const from = source.locator(`[data-handleid="right-${suffix}"]`);
      await page.mouse.move(sx + 18, sy);
      expect(await from.isVisible()).toBe(false);
      await page.mouse.move(sx + 10, sy);
      await from.waitFor();
      expect(await source.locator("[data-handleid]:visible").count()).toBe(3);
      await page.mouse.move(sx - 1, sy);
      await page.mouse.down();
      await page.mouse.move(b.x - 21, ty, { steps: 5 });
      await slot(`left-${suffix}`).waitFor();
      expect(await target.locator("[data-handleid]:visible").count()).toBe(3);
      expect(await target.locator(".valid").count()).toBe(0);
      await page.mouse.move(b.x - 9, ty);
      await target.locator(`[data-handleid="left-${suffix}"].valid`).waitFor();
      await page.mouse.up();
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.flowTest.changes
              .at(-1)
              ?.elements.filter((e) => e.type === "connection")
              .map((e) => [e.sourceHandle, e.targetHandle]),
          ),
        )
        .toContainEqual([`right-${suffix}`, `left-${suffix}`]);
    }
    const saved = await page.evaluate(() => JSON.stringify(window.flowTest.changes.at(-1)));
    await loadEditor();
    await page.evaluate((raw) => window.flowTest.setScene(JSON.parse(raw)), saved);
    await expect.poll(() => page.locator(".react-flow__edge-path").count()).toBe(2);
    await page.goto(`${origin}/flow-board-render.html`);
    await page.evaluate((raw) => window.prepareFlowBoardScene(JSON.parse(raw)), saved);
    // Inspect both exported paths in the rendered (fitted) coordinate system.
    const fractions = await page.evaluate(() => {
      const paths = Array.from(
        document.querySelectorAll<SVGPathElement>("[data-render-connections] path[stroke]"),
      );
      const a = document.querySelector('[data-render-node="source"]')!.getBoundingClientRect();
      const b = document.querySelector('[data-render-node="target"]')!.getBoundingClientRect();
      return paths.map((path) => {
        const matrix = path.getScreenCTM()!;
        const start = path.getPointAtLength(0).matrixTransform(matrix);
        const end = path.getPointAtLength(path.getTotalLength()).matrixTransform(matrix);
        return [(start.y - a.top) / a.height, (end.y - b.top) / b.height];
      });
    });
    expect(fractions).toHaveLength(2);
    for (const [i, pair] of fractions.entries()) {
      for (const fraction of pair) {
        expect(fraction).toBeCloseTo(i === 0 ? 0.25 : 0.75);
      }
    }
  });
  it("reveals handles on touch selection but not when the board is locked", async () => {
    const touch = await browser.newPage({ hasTouch: true, viewport: { width: 900, height: 700 } });
    try {
      await touch.goto(`${origin}/src/features/flow/editor.test.html`);
      await touch.waitForFunction(() => window.flowTest?.ready);
      const scene = fromDiagram(
        { nodes: [makeNode("card", 200, 100, undefined, "card")], edges: [] },
        empty,
      );
      await touch.evaluate(
        (raw) => window.flowTest.setScene(JSON.parse(raw)),
        JSON.stringify(scene),
      );
      await touch.getByRole("button", { name: "Fit View", exact: true }).tap();
      const card = touch.getByTestId("component-card");
      const visible = card.locator("[data-handleid]:visible");
      expect(await visible.count()).toBe(0);
      await card.tap();
      await expect.poll(() => visible.count()).toBe(12);
      await touch.evaluate(() => window.flowTest.setLocked(true));
      await expect.poll(() => visible.count()).toBe(0);
    } finally {
      await touch.close();
    }
  });
  it("saves connection label and color through the dialog submit button", async () => {
    await loadEditor();
    const scene = fromDiagram(
      {
        nodes: [
          makeNode("card", 100, 100, defaults("card"), "source"),
          makeNode("comment", 600, 100, defaults("comment"), "target"),
        ],
        edges: [{ ...edgeOptions, id: "editable", source: "source", target: "target" }],
      },
      empty,
    );
    await page.evaluate((raw) => window.flowTest.setScene(JSON.parse(raw)), JSON.stringify(scene));
    await page
      .locator('.react-flow__edge[data-id="editable"] .react-flow__edge-interaction')
      .dispatchEvent("dblclick");
    const dialog = page.getByRole("dialog", { name: "Edit connection" });
    await dialog.getByLabel("Label", { exact: true }).fill("Reviewed connection");
    await dialog.getByLabel("Custom accent color").fill("#123456");
    await dialog.getByRole("button", { name: "Save connection", exact: true }).click();
    await expect.poll(() => dialog.count()).toBe(0);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const edge = window.flowTest.changes
            .at(-1)
            ?.elements.find((element) => element.id === "editable");
          return edge?.type === "connection" ? { label: edge.label, color: edge.color } : null;
        }),
      )
      .toEqual({ label: "Reviewed connection", color: "#123456" });
  });

  it("undoes a resize and a node/connection deletion as separate complete gestures", async () => {
    await loadEditor();
    const first = fromDiagram(
      {
        nodes: [
          makeNode("card", 100, 100, defaults("card"), "resizable"),
          makeNode("comment", 600, 100, defaults("comment"), "other"),
        ],
        edges: [{ ...edgeOptions, id: "edge", source: "resizable", target: "other" }],
      },
      empty,
    );
    await page.evaluate((raw) => window.flowTest.setScene(JSON.parse(raw)), JSON.stringify(first));
    const node = page.getByTestId("component-resizable");
    await node.click({ position: { x: 90, y: 30 } });
    const handle = page.locator(
      '.react-flow__node[data-id="resizable"] .react-flow__resize-control.handle.bottom.right',
    );
    const box = await handle.boundingBox();
    if (!box) {
      throw new Error("Missing resize handle");
    }
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 95, box.y + 60, { steps: 10 });
    expect(await page.evaluate(() => window.flowTest.changes.length)).toBe(0);
    await page.mouse.up();
    await page.waitForFunction(() => window.flowTest.events.at(-1) === "idle");
    expect(await page.evaluate(() => window.flowTest.changes.length)).toBe(1);
    await expect
      .poll(() =>
        page.evaluate(
          () => window.flowTest.changes.at(-1)?.elements.find((e) => e.id === "resizable")?.width,
        ),
      )
      .not.toBe(300);
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect
      .poll(() =>
        page.evaluate(
          () => window.flowTest.changes.at(-1)?.elements.find((e) => e.id === "resizable")?.width,
        ),
      )
      .toBe(300);
    expect(await page.getByRole("button", { name: "Undo", exact: true }).isDisabled()).toBe(true);
    await node.click({ position: { x: 90, y: 30 } });
    await page.keyboard.press("Delete");
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.flowTest.changes
            .at(-1)
            ?.elements.filter((e) => !e.isDeleted)
            .map((e) => e.id)
            .sort(),
        ),
      )
      .toEqual(["other"]);
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.flowTest.changes
            .at(-1)
            ?.elements.filter((e) => !e.isDeleted)
            .map((e) => e.id)
            .sort(),
        ),
      )
      .toEqual(["edge", "other", "resizable"]);
    expect(await page.getByRole("button", { name: "Undo", exact: true }).isDisabled()).toBe(true);
    const path = page.locator('.react-flow__edge[data-id="edge"] .react-flow__edge-path');
    expect(await path.evaluate((e) => getComputedStyle(e).stroke)).toBe("rgb(0, 0, 0)");
    expect(await path.evaluate((e) => getComputedStyle(e).strokeWidth)).toBe("2px");
    expect(await page.evaluate(() => window.flowTest.errors)).toEqual([]);
  });

  it("undoes saved properties without native text undo or incoming agent changes becoming board undo steps", async () => {
    await loadEditor();
    const dismiss = page.getByRole("button", { name: "Dismiss board status" });
    expect(await dismiss.count()).toBe(0);
    const first = fromDiagram(
      {
        nodes: [
          makeNode("card", 100, 100, defaults("card"), "mine"),
          makeNode("comment", 600, 100, defaults("comment"), "agent"),
        ],
        edges: [],
      },
      empty,
    );
    await page.evaluate((raw) => window.flowTest.setScene(JSON.parse(raw)), JSON.stringify(first));
    await page.getByTestId("component-mine").dblclick({ position: { x: 90, y: 30 } });
    await page.getByLabel("Title", { exact: true }).fill("My change");
    await page.keyboard.press("Control+z");
    expect(await page.evaluate(() => window.flowTest.changes.length)).toBe(0);
    await page.getByLabel("Title", { exact: true }).fill("My change");
    await page.getByRole("button", { name: "Save changes", exact: true }).click();
    await expect
      .poll(() =>
        page.evaluate(
          () => window.flowTest.changes.at(-1)?.elements.find((e) => e.id === "mine")?.props,
        ),
      )
      .toMatchObject({ title: "My change" });
    const count = await page.evaluate(() => window.flowTest.changes.length);
    await page.evaluate(() => {
      const next = structuredClone(window.flowTest.changes.at(-1)!);
      const element = next.elements.find((e) => e.id === "agent")!;
      if (!element.props || typeof element.props !== "object" || Array.isArray(element.props)) {
        throw new Error("Expected component props");
      }
      element.props = { ...element.props, title: "Agent change" };
      element.version = Number(element.version) + 1;
      window.flowTest.setScene(next);
    });
    await page.waitForTimeout(100);
    expect(await page.evaluate(() => window.flowTest.changes.length)).toBe(count);
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    const undone = await page.evaluate(() => window.flowTest.changes.at(-1)!);
    expect(undone.elements.find((e) => e.id === "mine")?.props).toMatchObject({
      title: defaults("card").title,
    });
    expect(undone.elements.find((e) => e.id === "agent")?.props).toMatchObject({
      title: "Agent change",
    });
    await page.getByRole("button", { name: "Redo", exact: true }).click();
    await page.evaluate(() => {
      const next = structuredClone(window.flowTest.changes.at(-1)!);
      const element = next.elements.find((e) => e.id === "mine")!;
      if (!element.props || typeof element.props !== "object" || Array.isArray(element.props)) {
        throw new Error("Expected component props");
      }
      element.props = { ...element.props, title: "Newer external edit" };
      element.version = Number(element.version) + 1;
      window.flowTest.setScene(next);
    });
    await expect
      .poll(() => page.getByRole("button", { name: "Undo", exact: true }).isDisabled())
      .toBe(true);
    const notice = page
      .getByRole("status")
      .filter({ hasText: "Undo/redo for items changed elsewhere has been cleared." });
    await page.getByRole("button", { name: "Pan", exact: true }).click();
    expect(await notice.isVisible()).toBe(true);
    await dismiss.focus();
    await page.keyboard.press("Enter");
    expect(await notice.count()).toBe(0);
    expect(await dismiss.count()).toBe(0);
    expect(
      await page.getByTestId("flow-board-editor").evaluate((el) => el === document.activeElement),
    ).toBe(true);
    expect(await page.evaluate(() => window.flowTest.errors)).toEqual([]);
  });

  it("renders comment nodes with an even thin outline and no left accent stripe in editor and exports", async () => {
    const scene = fromDiagram(
      { nodes: [makeNode("comment", 100, 100, defaults("comment"), "comment")], edges: [] },
      empty,
    );
    for (const mode of ["editor", "renderer"]) {
      if (mode === "editor") {
        await loadEditor();
        await page.evaluate(
          (raw) => window.flowTest.setScene(JSON.parse(raw)),
          JSON.stringify(scene),
        );
      } else {
        await page.goto(`${origin}/flow-board-render.html`);
        await page.waitForFunction(() => !!window.prepareFlowBoardScene);
        await page.evaluate(
          (raw) => window.prepareFlowBoardScene(JSON.parse(raw)),
          JSON.stringify(scene),
        );
      }
      const comment = page.locator('[data-kind="comment"]');
      await comment.waitFor();
      const style = await comment.evaluate((element) => {
        const css = getComputedStyle(element);
        return {
          widths: [
            css.borderTopWidth,
            css.borderRightWidth,
            css.borderBottomWidth,
            css.borderLeftWidth,
          ],
          colors: [
            css.borderTopColor,
            css.borderRightColor,
            css.borderBottomColor,
            css.borderLeftColor,
          ],
          background: css.backgroundColor,
        };
      });
      expect(style.widths).toEqual(["1px", "1px", "1px", "1px"]);
      expect(new Set(style.colors).size).toBe(1);
      expect(style.background).not.toBe("rgb(255, 255, 255)");
    }
  });

  it("keeps component-editor copy minimal, uses an icon-only circular custom color picker and fixes textarea size", async () => {
    await loadEditor();
    await page.getByRole("button", { name: "Add a component", exact: true }).click();
    await page.getByRole("button", { name: "Add Card", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Add Card", exact: true });
    await dialog.waitFor();
    expect(
      await dialog
        .getByText("These are React components, not flattened drawings.", { exact: true })
        .count(),
    ).toBe(0);
    expect(await dialog.getByText("Up to 2 MiB", { exact: true }).count()).toBe(1);
    expect(await dialog.getByText(/Local images only|No external requests/).count()).toBe(0);
    expect(
      await dialog.getByLabel("Body", { exact: true }).evaluate((e) => getComputedStyle(e).resize),
    ).toBe("none");
    const input = dialog.getByLabel("Custom accent color", { exact: true });
    const custom = input.locator("..");
    expect((await custom.textContent())?.trim()).toBe("");
    expect(await custom.locator("svg").count()).toBe(1);
    const presetBox = await dialog
      .getByRole("button", { name: "Use #f28b3c", exact: true })
      .boundingBox();
    const customBox = await custom.boundingBox();
    expect(customBox?.width).toBe(presetBox?.width);
    expect(customBox?.height).toBe(presetBox?.height);
    expect(await custom.evaluate((e) => getComputedStyle(e).borderRadius)).toBe("50%");
    expect(
      await input.evaluate((e) => {
        const box = e.getBoundingClientRect();
        return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === e;
      }),
    ).toBe(true);
    await input.focus();
    expect(await custom.evaluate((e) => getComputedStyle(e).outlineWidth)).toBe("2px");
    await input.evaluate((e) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(e, "#123456");
      e.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await expect.poll(() => custom.getAttribute("data-selected")).toBe("true");
    await dialog.getByRole("button", { name: "Place on canvas", exact: true }).click();
    await placeOnCanvas();
    await expect
      .poll(() => page.evaluate(() => window.flowTest.changes.at(-1)?.elements[0]?.props))
      .toMatchObject({ color: "#123456" });
    expect(await page.evaluate(() => window.flowTest.errors)).toEqual([]);
  });

  it("requires confirmation for import, preserves tombstones and does not dirty-loop external changes", async () => {
    await loadEditor();
    const first = fromDiagram(
      { nodes: [makeNode("card", 0, 0, defaults("card"), "original")], edges: [] },
      empty,
    );
    await page.evaluate((raw) => window.flowTest.setScene(JSON.parse(raw)), JSON.stringify(first));
    await page.waitForTimeout(100);
    const backup = exportFlowScene(
      fromDiagram(
        { nodes: [makeNode("comment", 0, 0, defaults("comment"), "imported")], edges: [] },
        empty,
      ),
    );
    const upload = () =>
      page.getByLabel("Import flow JSON").setInputFiles({
        name: "backup.flow.json",
        mimeType: "application/json",
        buffer: Buffer.from(backup),
      });
    await upload();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    expect(await page.evaluate(() => window.flowTest.changes.length)).toBe(0);
    await upload();
    await page.getByRole("button", { name: "Replace drawing", exact: true }).click();
    await page.waitForFunction(() => window.flowTest.changes.length === 1);
    const result = await page.evaluate(() => JSON.stringify(window.flowTest.changes[0]));
    const parsed = boardSceneSchema.parse(JSON.parse(result));
    expect(parsed.elements.find((e) => e.id === "original")!.isDeleted).toBe(true);
    expect(parsed.elements.filter((e) => !e.isDeleted)).toHaveLength(1);
    expect(parsed.elements.filter((e) => !e.isDeleted)[0].id).not.toBe("imported");
    expect(await page.evaluate(() => window.flowTest.errors)).toEqual([]);
  });
  it("clears without a recovery checkpoint and supports undo/redo on desktop and mobile", async () => {
    const card = makeNode("card", 300, 100, defaults("card"), "card");
    card.data.image =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9l8AAAAASUVORK5CYII=";
    const first = fromDiagram(
      {
        nodes: [
          card,
          makeNode("comment", 100, 100, defaults("comment"), "comment"),
          makeInk(
            "ink",
            [
              [100, 300, 0.5],
              [200, 350, 0.8],
            ],
            "#243044",
            5,
            true,
          ),
        ],
        edges: [{ ...edgeOptions, id: "edge", source: "card", target: "comment" }],
      },
      empty,
    );
    try {
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await loadEditor();
        await page.evaluate((raw) => {
          window.flowTest.setScene(JSON.parse(raw));
          window.flowTest.checkpointError = "Recovery storage unavailable";
        }, JSON.stringify(first));
        const open = page.getByRole("button", { name: "Clear canvas", exact: true });
        const confirmation = page.getByRole("dialog", { name: "Clear canvas?", exact: true });
        await open.click();
        await confirmation.waitFor();
        const box = (await confirmation.boundingBox())!;
        expect(box.width).toBeLessThanOrEqual(440);
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
        expect(
          await confirmation.getByText("Remove all elements. You can undo this.").count(),
        ).toBe(1);
        const cancel = confirmation.getByRole("button", { name: "Cancel", exact: true });
        expect(await cancel.evaluate((element) => element === document.activeElement)).toBe(true);
        await cancel.click();
        expect(await page.evaluate(() => window.flowTest.changes.length)).toBe(0);
        await open.click();
        await page.keyboard.press("Escape");
        expect(await confirmation.count()).toBe(0);
        expect(await page.evaluate(() => window.flowTest.changes.length)).toBe(0);
        await open.click();
        await confirmation.getByRole("button", { name: "Clear canvas", exact: true }).click();
        await page.waitForFunction(() => window.flowTest.changes.length === 1);
        expect(await confirmation.count()).toBe(0);
        expect(
          await page.evaluate(() => window.flowTest.changes[0].elements.every((e) => e.isDeleted)),
        ).toBe(true);
        expect(await page.evaluate(() => window.flowTest.changes[0].files)).toEqual({});
        expect(await page.evaluate(() => window.flowTest.events)).not.toContain("checkpoint");
        const events = await page.evaluate(() => window.flowTest.events);
        expect(events.lastIndexOf("change")).toBeLessThan(events.lastIndexOf("idle"));
        await page.getByRole("button", { name: "Undo", exact: true }).click();
        await page.waitForFunction(() => window.flowTest.changes.length === 2);
        const restored = await page.evaluate(() => window.flowTest.changes[1]);
        expect(restored.elements.filter((e) => !e.isDeleted)).toHaveLength(first.elements.length);
        expect(
          restored.elements.map(({ version: _version, isDeleted: _deleted, ...e }) => e),
        ).toEqual(first.elements.map(({ version: _version, isDeleted: _deleted, ...e }) => e));
        expect(restored.files).toEqual(first.files);
        await page.getByRole("button", { name: "Redo", exact: true }).click();
        await page.waitForFunction(() => window.flowTest.changes.length === 3);
        expect(
          await page.evaluate(() => window.flowTest.changes[2].elements.every((e) => e.isDeleted)),
        ).toBe(true);
        expect(await page.evaluate(() => window.flowTest.errors)).toEqual([]);
      }
    } finally {
      await page.setViewportSize({ width: 1280, height: 900 });
    }
  });
  it("cancels import if recovery fails and checkpoints before publishing replacement", async () => {
    await loadEditor();
    const first = fromDiagram(
      { nodes: [makeNode("card", 0, 0, defaults("card"), "retained")], edges: [] },
      empty,
    );
    await page.evaluate((raw) => {
      window.flowTest.setScene(JSON.parse(raw));
      window.flowTest.checkpointError = "Recovery storage unavailable";
    }, JSON.stringify(first));
    await page.getByLabel("Import flow JSON").setInputFiles({
      name: "empty.flow.json",
      mimeType: "application/json",
      buffer: Buffer.from(exportFlowScene(empty)),
    });
    const confirmation = page.getByRole("dialog", { name: "Replace this drawing?", exact: true });
    await confirmation.getByRole("button", { name: "Replace drawing", exact: true }).click();
    await page.waitForFunction(() =>
      window.flowTest.errors.includes("Recovery storage unavailable"),
    );
    expect(await page.evaluate(() => window.flowTest.changes.length)).toBe(0);
    expect(await page.locator('[data-id="retained"]').count()).toBe(1);
    await page.evaluate(() => {
      window.flowTest.checkpointError = "";
    });
    await confirmation.getByRole("button", { name: "Replace drawing", exact: true }).click();
    await page.waitForFunction(() => window.flowTest.changes.length === 1);
    expect(
      await page.evaluate(() => window.flowTest.changes[0].elements.every((e) => e.isDeleted)),
    ).toBe(true);
    const events = await page.evaluate(() => window.flowTest.events);
    expect(events.lastIndexOf("checkpoint")).toBeLessThan(events.lastIndexOf("change"));
  });
  it("renders, selects, moves, resizes, deletes and screenshots safe primitives", async () => {
    const scene: BoardScene = {
      ...empty,
      elements: primitiveKinds.map((kind, i) => ({
        id: kind,
        type: "primitive",
        kind,
        x: 20 + i * 130,
        y: 180,
        width: 110,
        height: 100,
        version: 1,
        props: {
          ...defaultPrimitiveProps(),
          fill: "#cceeff",
          text: "SVG label",
          commands: [["M", 0, 0], ["Q", 50, 100, 100, 0], ["L", 0, 0], ["Z"]],
        },
      })),
    };
    await loadEditor();
    await page.evaluate((raw) => window.flowTest.setScene(JSON.parse(raw)), JSON.stringify(scene));
    const rectangle = page.getByTestId("primitive-rectangle");
    await rectangle.waitFor();
    await rectangle.click();
    const box = (await rectangle.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 35, box.y + box.height / 2 + 25, { steps: 5 });
    await page.mouse.up();
    await page.waitForFunction(() =>
      window.flowTest.changes.at(-1)?.elements.some((e) => e.id === "rectangle" && e.x > 150),
    );
    const handle = page.locator(
      '[data-id="rectangle"] .react-flow__resize-control.bottom.right.handle',
    );
    const hb = (await handle.boundingBox())!;
    await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
    await page.mouse.down();
    await page.mouse.move(hb.x + hb.width / 2 + 40, hb.y + hb.height / 2 + 30, { steps: 5 });
    await page.mouse.up();
    await page.waitForFunction(() =>
      window.flowTest.changes.at(-1)?.elements.some((e) => e.id === "rectangle" && e.width > 110),
    );
    await page.keyboard.press("Delete");
    await page.waitForFunction(() =>
      window.flowTest.changes.at(-1)?.elements.some((e) => e.id === "rectangle" && e.isDeleted),
    );
    expect(await page.evaluate(() => window.flowTest.errors)).toEqual([]);
    await page.goto(`${origin}/flow-board-render.html`);
    await page.waitForFunction(() => typeof window.prepareFlowBoardScene === "function");
    const size = await page.evaluate(
      (raw) => window.prepareFlowBoardScene(JSON.parse(raw)),
      JSON.stringify(scene),
    );
    await page.setViewportSize(size);
    expect(await page.locator("[data-render-node] svg").count()).toBe(5);
    expect(await page.locator("svg text").textContent()).toBe("SVG label");
    const png = await page.screenshot();
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    await page.setViewportSize({ width: 1280, height: 900 });
  });
  it("retains pen priority over an existing palm and suppresses native iPad Scribble touchstart", async () => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      hasTouch: true,
      userAgent: "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
    });
    const penPage = await context.newPage();
    await penPage.goto(`${origin}/src/features/flow/editor.test.html`);
    await penPage.waitForFunction(() => window.flowTest?.ready);
    await penPage.getByRole("button", { name: "Draw", exact: true }).click();
    const suppressed = await penPage
      .getByTestId("ink-surface")
      .evaluate(
        (el) =>
          !el.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, cancelable: true })),
      );
    expect(suppressed).toBe(true);
    const session = await context.newCDPSession(penPage);
    await session.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: 900, y: 600, id: 1 }],
    });
    for (let i = 0; i < 3; i++) {
      await session.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: 600 + i * 50,
        y: 400,
        button: "left",
        buttons: 1,
        pointerType: "pen",
        force: 0.4,
      });
      await session.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: 630 + i * 50,
        y: 450,
        button: "left",
        buttons: 1,
        pointerType: "pen",
        force: 0.8,
      });
      await session.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: 640 + i * 50,
        y: 420,
        button: "left",
        buttons: 0,
        pointerType: "pen",
        force: 0,
      });
    }
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await penPage.waitForFunction(
      () =>
        window.flowTest.changes.at(-1)?.elements.filter((e) => e.type === "ink" && !e.isDeleted)
          .length === 3,
    );
    expect(await penPage.evaluate(() => window.flowTest.errors)).toEqual([]);
    await context.close();
  });
  it("captures real local-font DOM with tables, raster images, ink, connections and auto-height content", async () => {
    await page.goto(`${origin}/flow-board-render.html`);
    await page.waitForFunction(() => !!window.prepareFlowBoardScene);
    const table = makeNode("table", -200, -100, defaults("table"), "table");
    table.data.rows = Array.from({ length: 35 }, (_, i) => [`Row ${i}`, "Local table"]);
    const card = makeNode("card", 300, 0, defaults("card"), "card");
    card.data.title = "Local image";
    card.data.image =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9l8AAAAASUVORK5CYII=";
    const scene = fromDiagram(
      {
        nodes: [
          table,
          card,
          makeInk(
            "ink",
            [
              [100, 500, 0.4],
              [400, 600, 0.9],
            ],
            "#243044",
            10,
            true,
          ),
        ],
        edges: [
          {
            id: "edge",
            source: "table",
            target: "card",
            label: "Connection",
            sourceHandle: "right",
            targetHandle: "left",
          },
        ],
      },
      empty,
    );
    const size = await page.evaluate(
      (raw) => window.prepareFlowBoardScene(JSON.parse(raw)),
      JSON.stringify(scene),
    );
    expect(size.width).toBeGreaterThan(100);
    expect(size.height).toBeGreaterThan(900);
    expect(size.width * size.height).toBeLessThanOrEqual(2_097_152);
    await page.setViewportSize(size);
    const png = await page.screenshot();
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect(png.length).toBeGreaterThan(10_000);
    expect(await page.getByText("Row 34", { exact: true }).isVisible()).toBe(true);
    expect(await page.locator('svg path[stroke="#000000"][stroke-width="2"]').count()).toBe(1);
    const smaller = await page.evaluate(
      (raw) => window.prepareFlowBoardScene(JSON.parse(raw), 0.5),
      JSON.stringify(scene),
    );
    expect(smaller.width).toBe(Math.floor(size.width / 2));
    expect(smaller.height).toBe(Math.floor(size.height / 2));
    const emptySize = await page.evaluate(
      (raw) => window.prepareFlowBoardScene(JSON.parse(raw)),
      JSON.stringify(empty),
    );
    expect(emptySize).toEqual({ width: 320, height: 256 });
    expect(requests.filter((path) => path.startsWith("/api/"))).toEqual([]);
    expect(requests.some((path) => path.endsWith(".woff2"))).toBe(true);
  });
  it("fails explicitly on corrupt images and broken local fonts", async () => {
    await page.goto(`${origin}/flow-board-render.html`);
    await page.waitForFunction(() => !!window.prepareFlowBoardScene);
    const n = makeNode("card", 0, 0);
    n.data.image = "data:image/png;base64,iVBORw0KGgo=";
    const scene = fromDiagram({ nodes: [n], edges: [] }, empty);
    await expect(
      page.evaluate((raw) => window.prepareFlowBoardScene(JSON.parse(raw)), JSON.stringify(scene)),
    ).rejects.toThrow(/image/i);
    const context = await browser.newContext();
    const fontPage = await context.newPage();
    await fontPage.route(/\.(?:woff2?|ttf)$/, (route) => route.abort());
    await fontPage.goto(`${origin}/flow-board-render.html`);
    await fontPage.waitForFunction(() => !!window.prepareFlowBoardScene);
    await expect(
      fontPage.evaluate(
        (raw) => window.prepareFlowBoardScene(JSON.parse(raw)),
        JSON.stringify(empty),
      ),
    ).rejects.toThrow();
    await context.close();
  });
});

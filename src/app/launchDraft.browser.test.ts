import { chromium } from "playwright";
import type { Browser } from "playwright";
import { build, preview } from "vite";
import type { PreviewServer } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Snapshot } from "../../packages/pi-live-chat/protocol";
import type { Agent, ShellTab } from "../shared/api/contracts";

let outDir: string;
let server: PreviewServer;
let browser: Browser;
let origin: string;
let chatFrame: Promise<Snapshot>;

beforeAll(async () => {
  outDir = await mkdtemp(join(tmpdir(), "fernblick-launch-draft-"));
  const config = { configFile: false as const, logLevel: "silent" as const, build: { outDir } };
  await build(config);
  server = await preview({
    ...config,
    preview: { host: "127.0.0.1", port: 0 },
    plugins: [
      {
        name: "live-chat-fixture",
        configurePreviewServer({ middlewares }) {
          middlewares.use((request, response, next) => {
            if (!request.url?.endsWith("/chat") || !request.url.startsWith("/api/agents/")) {
              next();
              return;
            }
            response.writeHead(200, { "Content-Type": "text/event-stream" });
            void chatFrame.then((snapshot) => {
              if (!response.destroyed) {
                response.write(`data: ${JSON.stringify(snapshot)}\n\n`);
              }
            });
          });
        },
      },
    ],
  });
  const url = server.resolvedUrls?.local[0];
  if (!url) {
    throw new Error("No test server URL");
  }
  origin = url;
  browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (outDir) {
    await rm(outDir, { recursive: true, force: true });
  }
});

it.each(["startup terminal", "New Agent dialog"])(
  "keeps typing and selection from the %s",
  async (entry) => {
    const fromTerminal = entry === "startup terminal";
    const page = await browser.newPage({ serviceWorkers: "block" });
    try {
      const shell: ShellTab = {
        label: "Starting Pi",
        pane_id: "w1:p1",
        tab_id: "w1:t1",
        workspace_id: "w1",
        revision: 1,
      };
      const agent: Agent = {
        ...shell,
        revision: 2,
        agent: "pi",
        agent_status: "idle",
        focused: false,
      };
      const snapshot: Snapshot = {
        type: "snapshot",
        version: 2,
        identity: {
          runtime: randomUUID(),
          pid: 1,
          processStart: "1",
          pane: shell.pane_id,
          herdrSocket: "/fixture.sock",
          sessionId: "session-1",
          sessionFile: "/fixture.jsonl",
        },
        seq: 1,
        epoch: randomUUID(),
        busy: false,
        sendPending: false,
        truncated: false,
        messages: [{ id: "ready", role: "assistant", text: "Pi is ready" }],
        status: { cwd: "/", totalTokens: 0, cost: 0 },
      };
      let launched = fromTerminal;
      let detected = false;
      let allowStartupPoll!: () => void;
      const startupPoll = new Promise<void>((resolve) => {
        allowStartupPoll = resolve;
      });
      let allowChat!: () => void;
      chatFrame = new Promise<Snapshot>((resolve) => {
        allowChat = () => resolve(snapshot);
      });
      const writes: Array<string> = [];
      let releasePrompt: (() => void) | undefined;
      await page.route(
        (url) => url.pathname.startsWith("/api/"),
        async (route) => {
          const path = new URL(route.request().url()).pathname;
          if (route.request().method() !== "GET") {
            writes.push(path);
          }
          if (path === "/api/agents" && route.request().method() === "POST") {
            launched = true;
            await route.fulfill({ status: 201, json: { agent } });
          } else if (path === "/api/agents") {
            if (launched && !fromTerminal && !detected) {
              await startupPoll;
            }
            await route.fulfill({
              json: {
                agents: detected ? [agent] : [],
                tabs: launched && !detected ? [shell] : [],
                workspaces: [{ workspace_id: "w1", label: "Project" }],
              },
            });
          } else if (path.endsWith("/prompt")) {
            const body: unknown = route.request().postDataJSON();
            if (!body || typeof body !== "object" || !("requestId" in body)) {
              await route.fulfill({ status: 400 });
              return;
            }
            await new Promise<void>((resolve) => {
              releasePrompt = resolve;
            });
            await route.fulfill({ json: { type: "ack", id: body.requestId, outcome: "invoked" } });
          } else if (path.endsWith("/chat")) {
            await route.continue();
          } else if (path.endsWith("/output")) {
            await route.fulfill({
              json: {
                ...shell,
                format: "text",
                source: "visible",
                text: "Launching…",
                truncated: false,
              },
            });
          } else {
            await route.fulfill({ status: 404 });
          }
        },
      );
      const chat = page.getByRole("textbox", { name: /^Message / });
      await page.goto(new URL(fromTerminal ? "/panes/w1%3Ap1/chat" : "/", origin).href);
      if (!fromTerminal) {
        await page.getByRole("button", { name: "Open create menu" }).click({ timeout: 8000 });
        await page.getByRole("button", { name: /^New Agent/ }).click({ timeout: 8000 });
        await page
          .getByRole("button", { name: "Create agent", exact: true })
          .click({ timeout: 8000 });
      }
      const startupInput = fromTerminal
        ? page.getByRole("textbox", { name: "Shell command" })
        : chat;
      await startupInput.click({ timeout: 8000 });
      await page.keyboard.type("Please review tests");
      await startupInput.evaluate((element) => {
        const node = element.closest("textarea");
        if (!node) {
          throw new Error("Expected a textarea");
        }
        node.setSelectionRange(7, 13, "backward");
      });
      if (!fromTerminal) {
        const stalePoll = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === "/api/agents" &&
            response.request().method() === "GET",
        );
        allowStartupPoll();
        await stalePoll;
        // Wait for the stale dashboard to render before changing the fixture.
        await page
          .getByTestId("pane-row")
          .filter({ hasText: "Shell terminal" })
          .waitFor({ state: "attached", timeout: 3000 });
        expect(await chat.inputValue({ timeout: 1000 })).toBe("Please review tests");
      }
      detected = true;
      allowChat();
      await page.getByText("Pi is ready", { exact: true }).waitFor({ timeout: 6000 });
      expect(
        await chat.evaluate((element) => {
          const node = element.closest("textarea");
          if (!node) {
            throw new Error("Expected a textarea");
          }
          return [
            node.value,
            document.activeElement === node,
            node.selectionStart,
            node.selectionEnd,
            node.selectionDirection,
          ];
        }),
      ).toEqual(["Please review tests", true, 7, 13, "backward"]);
      await page.keyboard.type("run");
      expect(await chat.inputValue()).toBe("Please run tests");
      expect(writes).toEqual(fromTerminal ? [] : ["/api/agents"]);
      if (!fromTerminal) {
        const send = page.getByRole("button", { name: "Send message" });
        for (const method of ["Enter", "button"] as const) {
          await chat.fill(`Send with ${method}`);
          if (method === "Enter") {
            await chat.press("Enter");
          } else {
            await send.click({ timeout: 3000 });
          }
          const spinner = page.getByTestId("send-spinner");
          await spinner.waitFor({ timeout: 3000 });
          await expect.poll(() => Boolean(releasePrompt)).toBe(true);
          try {
            expect(await chat.evaluate((node) => node === document.activeElement)).toBe(true);
          } finally {
            releasePrompt?.();
            releasePrompt = undefined;
          }
          await spinner.waitFor({ state: "hidden" });
          expect(await chat.evaluate((node) => node === document.activeElement)).toBe(true);
          expect(await chat.inputValue()).toBe("");
        }
      }
    } finally {
      await page.close();
    }
  },
  30_000,
);

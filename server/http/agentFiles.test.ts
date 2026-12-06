import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { targetOf } from "../../packages/pi-live-chat/protocol.js";
import { HerdrService } from "../herdr/herdrService.js";
import { HerdrClient } from "../herdr/HerdrClient.js";
import { eventSnapshot, eventAgent } from "../pi/liveEventFixtures.js";
import { LiveBridge } from "../pi/liveBridge.js";
import { createHttpServer } from "./server.js";

let dir: string;
let cwd: string;
let origin: string;
let server: Server;
const peer = { socket: new Socket(), snapshot: eventSnapshot(), boardRequests: 0 };
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fb-agent-files-"));
  cwd = join(dir, "project");
  await mkdir(join(cwd, "docs"), { recursive: true });
  await writeFile(join(cwd, "docs", "plan.md"), "# Plan\n");
  await writeFile(join(cwd, "code.ts"), "export {};");
  await writeFile(join(cwd, ".secret"), "hidden");
  await mkdir(join(cwd, ".config"));
  await writeFile(join(cwd, ".config", ".settings"), "nested");
  await symlink(dir, join(cwd, "linked-dir"));
  await symlink(join(cwd, ".secret"), join(cwd, "linked-file"));
  peer.snapshot.status.cwd = cwd;
  const service = new HerdrService(new HerdrClient(join(dir, "unused.sock")));
  vi.spyOn(service, "getAgent").mockResolvedValue(eventAgent);
  const bridge = new LiveBridge(join(dir, "pi.sock"), join(dir, "herdr.sock"));
  vi.spyOn(bridge, "resolve").mockResolvedValue(peer);
  vi.spyOn(bridge, "current").mockReturnValue(peer);
  server = createHttpServer(service, join(dir, "unused"), bridge);
  await new Promise<void>((done) => {
    server.listen(0, "127.0.0.1", done);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("No port");
  }
  origin = `http://127.0.0.1:${address.port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((done) => {
    server.close(() => done());
  });
  await rm(dir, { recursive: true, force: true });
});
function browse(path: string, extra = {}, from = origin) {
  return fetch(`${origin}/api/agents/w1%3Ap1/files`, {
    method: "POST",
    headers: { Origin: from, "Content-Type": "application/json" },
    body: JSON.stringify({ target: targetOf(peer.snapshot), expectedCwd: cwd, path, ...extra }),
  });
}
it("lists one level, folders first, and reads only the selected text", async () => {
  const root = await browse("");
  expect(root.headers.get("cache-control")).toContain("no-store");
  expect(await root.json()).toEqual({
    kind: "directory",
    entries: [
      { name: ".config", directory: true },
      { name: "docs", directory: true },
      { name: ".secret", directory: false },
      { name: "code.ts", directory: false },
    ],
    truncated: false,
  });
  expect(await (await browse("docs/plan.md")).json()).toEqual({ kind: "file", text: "# Plan\n" });
});
it("browses dot directories and previews dotfiles at any level", async () => {
  expect(await (await browse(".secret")).json()).toEqual({ kind: "file", text: "hidden" });
  expect(await (await browse(".config")).json()).toEqual({
    kind: "directory",
    entries: [{ name: ".settings", directory: false }],
    truncated: false,
  });
  expect(await (await browse(".config/.settings")).json()).toEqual({
    kind: "file",
    text: "nested",
  });
});
it("refuses out-of-root, malformed and linked paths, even when requested directly", async () => {
  for (const path of [
    dir,
    "../secret",
    "docs/../code.ts",
    ".config/../.secret",
    "./.secret",
    ".config//.settings",
    "linked-file",
    "linked-dir",
    "linked-dir/project/.secret",
  ]) {
    expect((await browse(path)).ok, path).toBe(false);
  }
});
it("requires the same origin, live conversation and working directory", async () => {
  expect((await browse("", {}, "https://other.invalid")).status).toBe(403);
  expect((await browse("", { expectedCwd: dir })).status).toBe(409);
  expect(
    (await browse("", { target: { ...targetOf(peer.snapshot), sessionId: "stale" } })).status,
  ).toBe(409);
});
it("rejects large, binary and invalid UTF-8 previews, but accepts empty text", async () => {
  for (const [content, status] of [
    [Buffer.alloc(262_145), 413],
    [Buffer.from([65, 0]), 415],
    [Buffer.from([255]), 415],
    [Buffer.alloc(0), 200],
  ] as const) {
    await writeFile(join(cwd, "sample"), content);
    expect((await browse("sample")).status).toBe(status);
  }
});

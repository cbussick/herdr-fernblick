import { mkdtemp, rm } from "node:fs/promises";
import type { Server as HttpServer } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { HerdrClient } from "../herdr/HerdrClient.js";
import { HerdrService } from "../herdr/herdrService.js";
import { createHttpServer } from "./server.js";
import { LiveBridge } from "../pi/liveBridge.js";

let directory: string;
let socketServer: net.Server;
let httpServer: HttpServer;
let base: string;
let label: string;
let rejectRename: boolean;
const requestSchema = z.discriminatedUnion("method", [
  z.object({
    id: z.string(),
    method: z.literal("tab.rename"),
    params: z.object({ tab_id: z.string(), label: z.string() }),
  }),
  z.object({
    id: z.string(),
    method: z.literal("pane.close"),
    params: z.object({ pane_id: z.string() }).strict(),
  }),
]);
const requests: Array<Pick<z.infer<typeof requestSchema>, "method" | "params">> = [];

beforeEach(async () => {
  label = "Original tab";
  rejectRename = false;
  requests.length = 0;
  directory = await mkdtemp(join(tmpdir(), "fernblick-rename-"));
  const socketPath = join(directory, "herdr.sock");
  socketServer = net.createServer((socket) => {
    socket.setEncoding("utf8");
    socket.once("data", (data) => {
      const request = requestSchema.parse(JSON.parse(String(data).trim()));
      requests.push({ method: request.method, params: request.params });
      if (request.method === "pane.close") {
        socket.end(`${JSON.stringify({ id: request.id, result: { type: "ok" } })}\n`);
        return;
      }
      if (rejectRename) {
        socket.end(
          `${JSON.stringify({ id: request.id, error: { code: "tab_not_found", message: "Tab not found" } })}\n`,
        );
        return;
      }
      label = request.params.label;
      // Captured from Herdr 0.9.0: tab.rename applies the label and returns tab_info.
      const result = { type: "tab_info", tab: { label, tab_id: "w1:t1", workspace_id: "w1" } };
      socket.end(`${JSON.stringify({ id: request.id, result })}\n`);
    });
  });
  await new Promise<void>((done) => {
    socketServer.listen(socketPath, done);
  });
  httpServer = createHttpServer(
    new HerdrService(new HerdrClient(socketPath)),
    "/unused",
    new LiveBridge(join(directory, "pi.sock"), socketPath),
  );
  await new Promise<void>((done) => {
    httpServer.listen(0, "127.0.0.1", done);
  });
  const address = httpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected a listening TCP server");
  }
  base = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  httpServer.closeAllConnections();
  await new Promise<void>((done) => {
    httpServer.close(() => done());
  });
  await new Promise<void>((done) => {
    socketServer.close(() => done());
  });
  await rm(directory, { recursive: true, force: true });
});

it("only closes the requested pane and requires same origin", async () => {
  const url = `${base}/api/panes/w1%3Ap2`;
  expect(
    (await fetch(url, { method: "DELETE", headers: { Origin: "https://other.example" } })).status,
  ).toBe(403);
  expect(requests).toEqual([]);
  const response = await fetch(url, { method: "DELETE", headers: { Origin: base } });
  expect(response.status).toBe(200);
  expect(requests).toEqual([{ method: "pane.close", params: { pane_id: "w1:p2" } }]);
});

it("rejects whole-tab deletion without sending a Herdr command", async () => {
  const response = await fetch(`${base}/api/tabs/w1%3At1`, {
    method: "DELETE",
    headers: { Origin: base },
  });
  expect(response.status).toBe(404);
  expect(requests).toEqual([]);
});

function rename() {
  return fetch(`${base}/api/tabs/w1%3At1`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({ label: "Renamed tab" }),
  });
}

it("acknowledges the first tab rename instead of failing after applying it", async () => {
  const response = await rename();
  expect(label).toBe("Renamed tab");
  expect(await response.json()).toEqual({ ok: true });
  expect(response.status).toBe(200);
  expect(requests).toEqual([
    { method: "tab.rename", params: { tab_id: "w1:t1", label: "Renamed tab" } },
  ]);
});

it("preserves real Herdr rename errors", async () => {
  rejectRename = true;
  const response = await rename();
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ error: "Tab not found", code: "tab_not_found" });
  expect(label).toBe("Original tab");
});

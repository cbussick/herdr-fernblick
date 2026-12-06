import { z } from "zod";
import {
  boardGrantSchema,
  boardTabSchema,
  boardTabsSchema,
  boardReplySchema,
  boardRevokeSchema,
  boardRunRevokeSchema,
  boardSceneSchema,
  boardStateSchema,
} from "../../packages/pi-live-chat/boardProtocol.js";
import { randomUUID } from "node:crypto";
import { defaultPrimitiveProps } from "../../packages/pi-live-chat/primitiveProtocol.js";
import { mkdtemp, rm, writeFile, readFile, readdir } from "node:fs/promises";
import { connect } from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { Agent } from "../../src/shared/api/contracts.js";
import { HerdrService } from "../herdr/herdrService.js";
import { HerdrClient } from "../herdr/HerdrClient.js";
import { boardSessionKey, LiveBridge } from "../pi/liveBridge.js";
import { BoardStore } from "../boards/storage.js";
import { createHttpServer } from "./server.js";
import { commandSchema, targetOf } from "../../packages/pi-live-chat/protocol.js";
import type { Snapshot } from "../../packages/pi-live-chat/protocol.js";
import type {
  BoardGrant,
  BoardState,
  BoardRequest,
} from "../../packages/pi-live-chat/boardProtocol.js";
import { receiveFrames, writeFrame } from "../../packages/pi-live-chat/transport.js";

const frameSchema = z.union([
  commandSchema,
  boardReplySchema,
  boardRevokeSchema,
  boardRunRevokeSchema,
  z.object({ type: z.literal("board-grant"), grant: boardGrantSchema }),
]);
type FixtureFrame = z.infer<typeof frameSchema>;

function requireValue<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) {
    throw new Error("Missing expected fixture value");
  }
  return value;
}

const grantEnvelopeSchema = z.object({ grant: boardGrantSchema });
const uploadReplySchema = z.object({ id: z.string() });
const snapshotReplySchema = z.object({ scene: boardSceneSchema });

const agent: Agent = {
  agent: "pi",
  pane_id: "w1:p1",
  agent_status: "idle",
  focused: false,
  revision: 1,
  workspace_id: "w1",
  tab_id: "w1:t1",
  agent_session: {
    agent: "pi",
    kind: "path",
    source: "pi",
    value: "/session.jsonl",
  },
};
let directory: string;
let bridge: LiveBridge;
let boards: BoardStore;
let server: Server;
let socket: Socket;
let base: string;
let snapshot: Snapshot;
let frames: Array<FixtureFrame>;
let acceptSend: boolean;
let autoAcknowledge: boolean;
let foreground: boolean;
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
  "base64",
);
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "fb-board-http-"));
  vi.stubEnv("FERNBLICK_UPLOAD_DIR", join(directory, "uploads"));
  frames = [];
  acceptSend = true;
  autoAcknowledge = true;
  foreground = true;
  bridge = new LiveBridge(join(directory, "pi.sock"), "/herdr.sock", async () => ({
    start: "456",
    foreground,
    alive: true,
    pane: agent.pane_id,
    herdrSocket: "/herdr.sock",
  }));
  boards = new BoardStore(join(directory, "boards"));
  bridge.setBoardRenderer(async () => png);
  await bridge.start();
  const service = new HerdrService(new HerdrClient(join(directory, "unused-herdr.sock")));
  vi.spyOn(service, "getAgent").mockResolvedValue(agent);
  server = createHttpServer(service, directory, bridge, boards);
  await new Promise<void>((done) => {
    server.listen(0, "127.0.0.1", done);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Missing HTTP fixture address");
  }
  base = `http://127.0.0.1:${address.port}`;
  snapshot = {
    type: "snapshot",
    version: 2,
    capabilities: { boards: true },
    epoch: randomUUID(),
    seq: 1,
    identity: {
      runtime: randomUUID(),
      pid: 123,
      processStart: "456",
      pane: agent.pane_id,
      herdrSocket: "/herdr.sock",
      sessionId: "session",
      sessionFile: "/session.jsonl",
    },
    busy: false,
    sendPending: false,
    truncated: false,
    messages: [],
    status: { cwd: "/project", totalTokens: 0, cost: 0 },
  };
  socket = connect(bridge.path);
  await new Promise<void>((done) => {
    socket.once("connect", done);
  });
  receiveFrames(socket, (raw) => {
    const frame = frameSchema.parse(raw);
    frames.push(frame);
    if (frame.type === "command" && autoAcknowledge) {
      writeFrame(socket, {
        type: "ack",
        id: frame.id,
        outcome: acceptSend ? "invoked" : "rejected",
        reason: acceptSend ? undefined : "Rejected by test Pi",
      });
    }
  });
  writeFrame(socket, snapshot);
  await vi.waitFor(() => expect(bridge.current(agent).snapshot.seq).toBe(1));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  socket?.destroy();
  server?.closeAllConnections();
  if (server) {
    await new Promise<void>((done) => {
      server.close(() => done());
    });
  }
  await bridge?.close();
  boards?.close();
  await rm(directory, { recursive: true, force: true });
});
type BoardTestPayload = {
  [key: string]: z.infer<ReturnType<typeof z.json>> | undefined;
};
async function post(action = "", extra: BoardTestPayload = {}, origin = base) {
  return fetch(`${base}/api/agents/w1:p1/board${action ? `/${action}` : ""}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ target: targetOf(snapshot), ...extra }),
  });
}
async function open() {
  const response = await post();
  expect(response.status).toBe(200);
  return boardStateSchema.parse(await response.json());
}
async function upload() {
  const response = await fetch(`${base}/api/uploads/images`, {
    method: "POST",
    headers: { Origin: base, "Content-Type": "image/png" },
    body: png,
  });
  expect(response.status).toBe(201);
  return uploadReplySchema.parse(await response.json()).id;
}
async function send(mode: "image" | "edit", state: BoardState) {
  const requestId = randomUUID();
  const response = await post(mode === "image" ? "send" : "prompt", {
    ...(mode === "image"
      ? { mode, uploadId: await upload() }
      : state.scene.elements.some((element) => !element.isDeleted)
        ? { uploadId: await upload() }
        : {}),
    boardId: state.id,
    revision: state.revision,
    text: "Review this",
    requestId,
  });
  return {
    response,
    requestId,
    command: frames.filter((f) => f.type === "command" && f.action === "send").at(-1),
  };
}
async function rpc(
  grant: BoardGrant,
  action: BoardRequest["action"],
  extra: Partial<BoardRequest> = {},
) {
  const id = randomUUID();
  const request: BoardRequest = {
    type: "board-request",
    id,
    target: targetOf(snapshot),
    grantId: grant.grantId,
    boardId: grant.boardId,
    action,
    ...extra,
  };
  if (action === "read" && !("includeImage" in extra)) {
    request.includeImage = true;
  }
  writeFrame(socket, request);
  await vi.waitFor(() =>
    expect(frames.some((f) => f.type === "board-reply" && f.id === id)).toBe(true),
  );
  return requireValue(frames.filter((f) => f.type === "board-reply").find((f) => f.id === id));
}
async function control(
  action: "begin" | "grant" | "end" | "open" | "list",
  runId: string,
  lifetime?: "connection",
) {
  const id = randomUUID();
  writeFrame(socket, {
    type: "board-control",
    id,
    target: targetOf(snapshot),
    runId,
    action,
    lifetime,
  });
  await vi.waitFor(() =>
    expect(frames.some((f) => f.type === "board-reply" && f.id === id)).toBe(true),
  );
  return requireValue(frames.filter((f) => f.type === "board-reply").find((f) => f.id === id));
}

it("defaults new conversations to React Flow without converting an existing board", async () => {
  const created = await post();
  expect(created.status).toBe(200);
  const flow = boardStateSchema.parse(await created.json());
  expect(flow.scene).toMatchObject({ engine: "react-flow", elements: [] });
  const reopened = await post();
  expect(boardStateSchema.parse(await reopened.json()).scene.engine).toBe("react-flow");
});

it("uses the same persisted tab directory from the browser and Pi; selecting a tab does not retarget a prompt", async () => {
  const overview = await open();
  const tab = boardTabSchema.parse(await (await post("create", { title: "Notes" })).json());
  const notes = boardStateSchema.parse(await (await post("", { boardId: tab.id })).json());
  const command = (await send("edit", notes)).command;
  if (!command || command.action !== "send" || !command.board) {
    throw new Error("Missing prompt grant");
  }
  const grant = command.board;
  expect(grant.boardId).toBe(notes.id);
  expect((await rpc(grant, "activate")).ok).toBe(true);
  const made = await rpc(grant, "create", { title: "API sketch" });
  expect(made.ok).toBe(true);
  const api = boardTabSchema.extend({ url: z.string() }).parse(made.data);
  expect(api.url).toContain(`/sessions/session/whiteboard?boardId=${api.id}`);
  // Viewing the first tab while Pi works on the third must not redirect writes.
  await open();
  const createShape = {
    action: "apply" as const,
    operations: [{ op: "create" as const, id: "box", kind: "card" as const, x: 0, y: 0 }],
    baseRevision: 0,
    operationId: randomUUID(),
  };
  expect((await rpc(grant, "apply", createShape)).ok).toBe(true);
  expect(
    (
      await rpc(grant, "apply-tab", {
        ...createShape,
        action: "apply-tab",
        operationId: randomUUID(),
        selectedBoardId: api.id,
      })
    ).ok,
  ).toBe(true);
  expect((await boards.read(overview.id)).revision).toBe(0);
  expect((await boards.read(api.id)).revision).toBe(1);
  expect((await boards.read(notes.id)).revision).toBe(1);
  expect((await post("rename", { boardId: tab.id, title: "Decisions" })).status).toBe(200);
  const beforeRename = await boards.read(overview.id);
  const notify = vi.fn();
  const unsubscribe = boards.subscribeTabs(boardSessionKey(snapshot), notify);
  expect(
    await rpc(grant, "rename", { selectedBoardId: overview.id, title: "Architecture" }),
  ).toMatchObject({
    ok: true,
    data: { id: overview.id, title: "Architecture" },
  });
  expect(notify).toHaveBeenCalledOnce();
  unsubscribe();
  expect(await boards.read(overview.id)).toEqual(beforeRename);
  const tabs = boardTabsSchema.parse(await (await post("list")).json());
  expect(tabs.map((t) => [t.title, t.agentWorking])).toEqual([
    ["Architecture", false],
    ["Decisions", false],
    ["API sketch", true],
  ]);
  expect((await rpc(grant, "list")).data).toMatchObject({
    count: 3,
    pinnedBoardId: notes.id,
    boards: tabs,
  });
  const other = await boards.open(JSON.stringify(["/herdr.sock", "other"]));
  expect((await post("", { boardId: other.id })).status).toBe(403);
  expect((await post("rename", { boardId: other.id, title: "No" })).status).toBe(403);
  expect((await rpc(grant, "read-tab", { selectedBoardId: other.id })).ok).toBe(false);
  expect((await rpc(grant, "rename", { selectedBoardId: other.id, title: "No" })).ok).toBe(false);
  expect((await post("revoke", { boardId: api.id })).status).toBe(404);
  expect((await rpc(grant, "create", { title: "Another board" })).ok).toBe(true);
});
it("deletes through Pi and HTTP, notifies the open board, and never reuses a deleted grant or ID", async () => {
  const state = await open();
  const notes = boardTabSchema.parse(await (await post("create", { title: "Notes" })).json());
  const run = randomUUID();
  await control("begin", run);
  const { grant } = grantEnvelopeSchema.parse((await control("grant", run)).data);
  expect(grant.boardId).toBe(state.id);
  const query = new URLSearchParams({ ...targetOf(snapshot), boardId: state.id });
  const abort = new AbortController();
  try {
    const events = await fetch(`${base}/api/agents/w1:p1/board/events?${query}`, {
      signal: abort.signal,
    });
    const reader = requireValue(events.body).getReader();
    await reader.read();
    expect(await rpc(grant, "delete", { selectedBoardId: state.id })).toMatchObject({
      ok: true,
      data: { deletedBoardId: state.id, nextBoardId: notes.id },
    });
    const stream = await reader.read();
    expect(new TextDecoder().decode(stream.value)).toContain('"type":"deleted"');
  } finally {
    abort.abort();
  }
  expect((await post("", { boardId: state.id })).status).toBe(403);
  expect((await rpc(grant, "read")).ok).toBe(false);
  const refreshed = grantEnvelopeSchema.parse((await control("grant", run)).data).grant;
  expect(refreshed.boardId).toBe(notes.id);
  expect((await open()).id).toBe(notes.id);
  expect((await post("delete", { boardId: notes.id }, "http://other")).status).toBe(403);
  expect((await post("delete", { boardId: "b".repeat(64) })).status).toBe(403);
  expect((await post("delete", { boardId: notes.id })).status).toBe(200);
  expect((await rpc(refreshed, "read")).ok).toBe(false);
  expect((await open()).id).not.toBe(notes.id);
});

it("lists without a scene read and rejects an implicit terminal target once several boards exist", async () => {
  const run = randomUUID();
  expect((await control("begin", run)).ok).toBe(true);
  const spy = vi.spyOn(boards, "open");
  expect((await control("list", run)).data).toMatchObject({ count: 1 });
  expect(spy).not.toHaveBeenCalled();
  const { grant } = grantEnvelopeSchema.parse((await control("grant", run)).data);
  await post("create", { title: "Second" });
  expect(await rpc(grant, "read", { includeImage: false })).toMatchObject({
    ok: false,
    error: expect.stringContaining("Multiple whiteboards"),
  });
  expect(
    (await rpc(grant, "read-tab", { selectedBoardId: grant.boardId, includeImage: false })).ok,
  ).toBe(true);
});

it("exports unsynced drafts as a PNG without saving, granting tools or sending a prompt", async () => {
  const state = await open();
  const render = vi.fn(async () => png);
  bridge.setBoardRenderer(render);
  const draft = {
    ...state.scene,
    elements: [
      {
        id: "draft",
        type: "primitive",
        kind: "rectangle",
        version: 1,
        props: defaultPrimitiveProps(),
        x: 25,
        y: 30,
        width: 150,
        height: 100,
      },
    ],
  };
  const response = await post("export", {
    boardId: state.id,
    scene: draft,
    quality: "high",
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toBe("image/png");
  expect(response.headers.get("Cache-Control")).toContain("no-store");
  expect(response.headers.get("Content-Disposition")).toContain("whiteboard-high.png");
  expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
  expect(render).toHaveBeenCalledWith(draft, "high");
  expect(await boards.read(state.id)).toEqual(state);
  expect(frames.filter((f) => f.type === "command" || f.type === "board-grant")).toEqual([]);
});
it("enforces export ownership, origin, quality, scene and engine validation", async () => {
  const state = await open();
  const render = vi.fn(async () => png);
  bridge.setBoardRenderer(render);
  const input = { boardId: state.id, scene: state.scene, quality: "standard" };
  expect((await post("export", { ...input, boardId: "b".repeat(64) })).status).toBe(403);
  expect((await post("export", input, "https://evil.test")).status).toBe(403);
  expect((await post("export", { ...input, quality: "ultra" })).status).toBe(400);
  expect(
    (
      await post("export", {
        ...input,
        scene: { ...state.scene, engine: "excalidraw" },
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await post("export", {
        ...input,
        scene: { ...state.scene, background: "url(https://evil.test)" },
      })
    ).status,
  ).toBe(400);
  expect(render).not.toHaveBeenCalled();
});
it("revalidates export identity after rendering and rejects a stale session", async () => {
  const state = await open();
  bridge.setBoardRenderer(async () => {
    snapshot = { ...snapshot, seq: 2, epoch: randomUUID() };
    writeFrame(socket, snapshot);
    await vi.waitFor(() => expect(bridge.current(agent).snapshot.epoch).toBe(snapshot.epoch));
    return png;
  });
  expect(
    (
      await post("export", {
        boardId: state.id,
        scene: state.scene,
        quality: "standard",
      })
    ).status,
  ).toBe(409);
  expect((await boards.read(state.id)).revision).toBe(0);
});

it.each([undefined, "excalidraw"])(
  "rejects legacy engine %s with an actionable error and retains the file",
  async (engine) => {
    const state = await boards.open(boardSessionKey(snapshot));
    const path = join(directory, "boards", `${state.id}.json`);
    const bytes = JSON.stringify({
      ...state,
      scene: { ...state.scene, engine },
    });
    await writeFile(path, bytes, { mode: 0o600 });
    const response = await post();
    expect(response.status).toBe(410);
    expect(z.object({ error: z.string() }).parse(await response.json()).error).toContain(
      "no longer supported",
    );
    expect(await readFile(path, "utf8")).toBe(bytes);
  },
);

it("discovers components and creates, edits and connects them through terminal tools without a browser", async () => {
  const run = randomUUID();
  await control("begin", run);
  const result = await control("grant", run);
  const grant = grantEnvelopeSchema.parse(result.data).grant;
  expect(await rpc(grant, "catalog")).toMatchObject({
    ok: true,
    data: {
      engine: "react-flow",
      components: expect.arrayContaining([expect.objectContaining({ id: "card" })]),
    },
  });
  expect(await rpc(grant, "read", { includeImage: false })).toMatchObject({
    ok: true,
    data: { engine: "react-flow", revision: 0 },
  });
  expect(
    await rpc(grant, "apply", {
      baseRevision: 0,
      operationId: randomUUID(),
      operations: [
        {
          op: "create",
          id: "service",
          kind: "card",
          x: 10,
          y: 10,
          props: { title: "Service", body: "Handles requests" },
        },
        {
          op: "create",
          id: "database",
          kind: "table",
          x: 450,
          y: 10,
          props: {
            title: "Database",
            columns: ["Field", "Type"],
            rows: [["id", "UUID"]],
          },
        },
      ],
    }),
  ).toMatchObject({
    ok: true,
    data: { revision: 1, applied: ["service", "database"] },
  });
  await rpc(grant, "read", { includeImage: false });
  expect(
    await rpc(grant, "apply", {
      baseRevision: 1,
      operationId: randomUUID(),
      operations: [
        { op: "update", id: "service", props: { subtitle: "User API" } },
        {
          op: "create",
          id: "reads",
          kind: "connection",
          x: 0,
          y: 0,
          source: "service",
          target: "database",
          label: "Reads",
          dependsOn: ["service", "database"],
        },
      ],
    }),
  ).toMatchObject({ ok: true, data: { revision: 2 } });
  const saved = await boards.read(grant.boardId);
  expect(saved.scene.elements.find((e) => e.id === "service")?.props).toMatchObject({
    title: "Service",
    subtitle: "User API",
  });
  expect(saved.scene.elements.find((e) => e.id === "reads")).toMatchObject({
    type: "connection",
    source: "service",
    target: "database",
  });
  expect(saved.snapshots).toEqual([]);
});

it("does not let a late rejected web send revoke a newer native request", async () => {
  autoAcknowledge = false;
  const pending = bridge.request(agent, targetOf(snapshot), {
    action: "send",
    text: "Old web message",
    attachments: [],
  });
  await vi.waitFor(() => expect(frames.some((f) => f.type === "command")).toBe(true));
  const command = requireValue(frames.find((f) => f.type === "command"));
  const run = randomUUID();
  expect(await control("begin", run)).toMatchObject({ ok: true });
  writeFrame(socket, {
    type: "ack",
    id: command.id,
    outcome: "rejected",
    reason: "Late rejection",
  });
  expect(await pending).toMatchObject({ outcome: "rejected" });
  expect(await control("grant", run)).toMatchObject({ ok: true });
});

it("legacy reads without an image flag stay summary-only after backend upgrades", async () => {
  const run = randomUUID();
  await control("begin", run);
  const result = await control("grant", run);
  const grant = grantEnvelopeSchema.parse(result.data).grant;
  const render = vi.fn(async () => png);
  bridge.setBoardRenderer(render);
  const reply = await rpc(grant, "read", { includeImage: undefined });
  expect(reply).toMatchObject({ ok: true, data: { revision: 0 } });
  expect(reply.data).not.toHaveProperty("image");
  expect(render).not.toHaveBeenCalled();
});

it("slow rendering does not block opening or saving, and returns its captured revision", async () => {
  const run = randomUUID();
  await control("begin", run);
  const granted = await control("grant", run);
  const grant = grantEnvelopeSchema.parse(granted.data).grant;
  let finish!: (value: Buffer) => void;
  const render = vi.fn(
    () =>
      new Promise<Buffer>((resolve) => {
        finish = resolve;
      }),
  );
  bridge.setBoardRenderer(render);
  const reading = rpc(grant, "read");
  await vi.waitFor(() => expect(render).toHaveBeenCalled());
  let savingFinished = false;
  const state = await boards.read(grant.boardId);
  const saving = boards
    .save(state.id, state.revision, { ...state.scene, background: "#123456" })
    .then(() => {
      savingFinished = true;
    });
  try {
    await vi.waitFor(() => expect(savingFinished).toBe(true), {
      timeout: 1000,
    });
    expect(await open()).toMatchObject({
      revision: 1,
      scene: { background: "#123456" },
    });
  } finally {
    finish(png);
    await saving;
  }
  expect(await reading).toMatchObject({
    ok: true,
    data: { revision: 0, image: { mimeType: "image/png" } },
  });
  expect(render).toHaveBeenCalledWith(state.scene);
});

it("keeps connection-bound access through long preparation, settlement and idle, ending it on scope replacement", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const run = randomUUID();
    expect(await control("begin", run, "connection")).toMatchObject({
      ok: true,
      data: { expiresAt: null },
    });
    expect(await readdir(join(directory, "boards")).catch(() => [])).toEqual([]);
    vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
    const result = await control("grant", run);
    expect(result.ok).toBe(true);
    const grant = grantEnvelopeSchema.parse(result.data).grant;
    expect((await boards.read(grant.boardId)).access).toMatchObject({
      state: "active",
      expiresAt: null,
    });
    for (const busy of [true, false]) {
      snapshot = { ...snapshot, seq: snapshot.seq + 1, busy };
      writeFrame(socket, snapshot);
      await vi.waitFor(() => expect(bridge.current(agent).snapshot.seq).toBe(snapshot.seq));
    }
    vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
    expect(await rpc(grant, "read", { includeImage: false })).toMatchObject({
      ok: true,
    });
    expect(await control("end", run)).toMatchObject({ ok: true });
    expect(await rpc(grant, "read", { includeImage: false })).toMatchObject({
      ok: false,
    });
    expect(await control("grant", run)).toMatchObject({ ok: false });
    expect(await control("begin", run, "connection")).toMatchObject({
      ok: false,
    });
  } finally {
    vi.useRealTimers();
  }
});

it("returns the missing-session error before revoking a failed native activation", async () => {
  bridge.setBoardAgentResolver(async () => ({
    ...agent,
    agent_session: undefined,
  }));
  const runId = randomUUID();
  const start = frames.length;
  expect(await control("begin", runId)).toMatchObject({
    ok: false,
    error: "A saved Pi session is required for live chat",
  });
  expect(frames.slice(start).map((frame) => frame.type)).toEqual([
    "board-reply",
    "board-run-revoke",
  ]);
  bridge.setBoardAgentResolver(async () => agent);
  expect(await control("grant", runId)).toMatchObject({ ok: false });
  expect(await readdir(join(directory, "boards")).catch(() => [])).toEqual([]);
});

it("denies native board access when Herdr's saved session disagrees with the extension", async () => {
  bridge.setBoardAgentResolver(async () => ({
    ...agent,
    agent_session: {
      agent: "pi",
      kind: "path",
      source: "pi",
      value: "/different-session.jsonl",
    },
  }));
  const runId = randomUUID();
  expect(await control("begin", runId)).toMatchObject({
    ok: false,
    error: expect.stringContaining("session identities do not match"),
  });
  expect(await readdir(join(directory, "boards")).catch(() => [])).toEqual([]);
  bridge.setBoardAgentResolver(async () => agent);
  expect(await control("grant", runId)).toMatchObject({ ok: false });
});

it("invalidates native request authority at an epoch boundary", async () => {
  const runId = randomUUID();
  await control("begin", runId);
  const result = await control("grant", runId);
  const grant = grantEnvelopeSchema.parse(result.data).grant;
  const next = { ...snapshot, seq: 2, epoch: randomUUID() };
  writeFrame(socket, next);
  await vi.waitFor(() => expect(bridge.current(agent).snapshot.seq).toBe(2));
  expect(await rpc(grant, "read")).toMatchObject({ ok: false });
  expect(await control("grant", runId)).toMatchObject({ ok: false });
  snapshot = next;
  expect(await control("begin", randomUUID())).toMatchObject({ ok: true });
});

it("requires validated foreground identity before native create, and again after rendering", async () => {
  const rejected = randomUUID();
  foreground = false;
  expect(await control("begin", rejected)).toMatchObject({ ok: false });
  foreground = true;
  expect(await control("grant", rejected)).toMatchObject({ ok: false });
  expect(await readdir(join(directory, "boards")).catch(() => [])).toEqual([]);
  const runId = randomUUID();
  expect(await control("begin", runId)).toMatchObject({ ok: true });
  const result = await control("grant", runId);
  const grant = grantEnvelopeSchema.parse(result.data).grant;
  bridge.setBoardRenderer(async () => {
    foreground = false;
    return png;
  });
  expect(await rpc(grant, "read")).toMatchObject({
    ok: false,
    error: expect.stringContaining("no longer current"),
  });
});

it("grants native requests lazily with no browser, returns fresh on-demand PNG and never snapshots", async () => {
  const runId = randomUUID();
  expect(await control("begin", runId)).toMatchObject({ ok: true });
  expect(await readdir(join(directory, "boards")).catch(() => [])).toEqual([]);
  const result = await control("grant", runId);
  expect(result.ok).toBe(true);
  const grant = grantEnvelopeSchema.parse(result.data).grant;
  expect(await control("grant", runId)).toMatchObject({ data: { grant } });
  const render = vi.fn(async (_scene: BoardState["scene"]) => png);
  bridge.setBoardRenderer(render);
  expect(await rpc(grant, "read")).toMatchObject({
    ok: true,
    data: {
      revision: 0,
      elements: [],
      image: { mimeType: "image/png", data: png.toString("base64") },
    },
  });
  const state = await boards.read(grant.boardId);
  await boards.save(state.id, state.revision, {
    ...state.scene,
    background: "#123456",
  });
  expect(await rpc(grant, "read")).toMatchObject({
    ok: true,
    data: { revision: 1 },
  });
  expect(render.mock.calls.at(-1)).toEqual([{ ...state.scene, background: "#123456" }]);
  expect(await rpc(grant, "read", { includeImage: false })).toMatchObject({
    ok: true,
  });
  expect(render).toHaveBeenCalledTimes(2);
  expect((await boards.read(state.id)).snapshots).toEqual([]);
  expect((await readdir(join(directory, "boards"))).some((name) => name.includes("snapshot"))).toBe(
    false,
  );
});

it("revocation before first tool use cannot regrant the same request but next input can", async () => {
  const runId = randomUUID();
  expect(await control("begin", runId)).toMatchObject({ ok: true });
  expect(await bridge.command(agent, targetOf(snapshot), "stop")).toMatchObject({
    outcome: "invoked",
  });
  expect(await control("grant", runId)).toMatchObject({ ok: false });
  expect(await control("begin", runId)).toMatchObject({ ok: false });
  expect(await readdir(join(directory, "boards")).catch(() => [])).toEqual([]);
  const next = randomUUID();
  expect(await control("begin", next)).toMatchObject({ ok: true });
  expect(await control("grant", next)).toMatchObject({ ok: true });
  expect(await control("end", next)).toMatchObject({ ok: true });
  expect(await control("grant", next)).toMatchObject({ ok: false });
});

it("a failed visual read does not authorize edits to unseen targets", async () => {
  const run = randomUUID();
  await control("begin", run);
  const granted = await control("grant", run);
  const grant = grantEnvelopeSchema.parse(granted.data).grant;
  expect(
    await rpc(grant, "apply", {
      baseRevision: 0,
      operationId: randomUUID(),
      operations: [
        {
          op: "create",
          id: "box",
          kind: "card",
          x: 0,
          y: 0,
          width: 50,
          height: 50,
        },
      ],
    }),
  ).toMatchObject({ ok: true, data: { revision: 1 } });
  bridge.setBoardRenderer(async () => {
    throw new Error("Render failed");
  });
  expect(await rpc(grant, "read")).toMatchObject({ ok: false });
  expect(
    await rpc(grant, "apply", {
      baseRevision: 1,
      operationId: randomUUID(),
      operations: [{ op: "update", id: "box", x: 20 }],
    }),
  ).toMatchObject({
    ok: true,
    data: {
      applied: [],
      skipped: [{ id: "box", reason: "target_or_dependency_not_read_at_base_revision" }],
    },
  });
});

it("revalidates grants after asynchronous rendering and fails explicitly on bad/oversized PNGs", async () => {
  const runId = randomUUID();
  await control("begin", runId);
  const granted = await control("grant", runId);
  const grant = grantEnvelopeSchema.parse(granted.data).grant;
  for (const image of [
    Buffer.from("not PNG"),
    Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024)]),
  ]) {
    bridge.setBoardRenderer(async () => image);
    expect(await rpc(grant, "read")).toMatchObject({ ok: false });
  }
  let finish!: (png: Buffer) => void;
  const render = vi.fn(
    () =>
      new Promise<Buffer>((resolve) => {
        finish = resolve;
      }),
  );
  bridge.setBoardRenderer(render);
  const read = rpc(grant, "read");
  await vi.waitFor(() => expect(render).toHaveBeenCalled());
  await control("end", runId);
  finish(png);
  expect(await read).toMatchObject({ ok: false });
  expect(await control("grant", runId)).toMatchObject({ ok: false });
});

it("creates a conversation URL only with configured remote base, without granting model access", async () => {
  vi.stubEnv("FERNBLICK_PUBLIC_URL", "");
  const runId = randomUUID();
  expect(await control("open", runId)).toMatchObject({
    ok: false,
    error: expect.stringContaining("FERNBLICK_PUBLIC_URL"),
  });
  expect(await readdir(join(directory, "boards")).catch(() => [])).toEqual([]);
  vi.stubEnv("FERNBLICK_PUBLIC_URL", "https://remote.example.test/?old=1#old");
  expect(await control("open", runId)).toMatchObject({
    ok: true,
    data: {
      url: "https://remote.example.test/?pane=w1%3Ap1&session=session&whiteboard=1",
    },
  });
  expect(await control("grant", runId)).toMatchObject({ ok: false });
  expect((await boards.read(BoardStore.idFor(boardSessionKey(snapshot)))).access).toBeNull();
});

it("allows a nonempty-board prompt without automatic browser PNG", async () => {
  const state = await open();
  await boards.save(state.id, 0, {
    ...state.scene,
    elements: [
      {
        id: "ink",
        type: "ink",
        x: 0,
        y: 0,
        width: 30,
        height: 20,
        version: 1,
        props: {
          points: [
            [0, 0, 0.5],
            [30, 20, 0.5],
          ],
          color: "#243044",
          size: 5,
          pressure: true,
          w: 30,
          h: 20,
        },
      },
    ],
  });
  const response = await post("prompt", {
    boardId: state.id,
    revision: 1,
    text: "Read it on demand",
    requestId: randomUUID(),
  });
  expect(response.status).toBe(200);
  expect(frames.find((f) => f.type === "command")).toMatchObject({
    action: "send",
    attachments: [],
  });
});

it("persists a conversation board and denies foreign origins, boards and stale targets", async () => {
  const state = await open();
  expect((await open()).id).toBe(state.id);
  expect((await post("", {}, "https://foreign.invalid")).status).toBe(403);
  expect(
    (
      await post("save", {
        boardId: "a".repeat(64),
        baseRevision: 0,
        scene: state.scene,
      })
    ).status,
  ).toBe(403);
  expect((await post("", { target: { ...targetOf(snapshot), epoch: randomUUID() } })).status).toBe(
    409,
  );
  const scene = { ...state.scene, background: "#e7f2fc" };
  const saved = await post("save", {
    boardId: state.id,
    baseRevision: 0,
    scene,
  });
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({ revision: 1, scene });
  expect((await post("save", { boardId: state.id, baseRevision: 0, scene })).status).toBe(409);
});
it("empty-board prompts grant editing without PNGs or snapshots, and each later prompt gets fresh access", async () => {
  const state = await open();
  async function prompt(text: string) {
    const requestId = randomUUID();
    const response = await post("prompt", {
      boardId: state.id,
      revision: state.revision,
      text,
      requestId,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      id: requestId,
      outcome: "invoked",
    });
    return requireValue(frames.filter((f) => f.type === "command" && f.action === "send").at(-1));
  }
  const first = await prompt("Draw an elephant");
  expect(first.attachments).toEqual([]);
  expect(first.text).toBe("Draw an elephant");
  const grant = boardGrantSchema.parse(first.board);
  expect(grant.mode).toBe("edit");
  expect((await open()).snapshots).toHaveLength(0);
  expect(await rpc(grant, "activate")).toMatchObject({ ok: true });
  expect(await rpc(grant, "read")).toMatchObject({ ok: true });
  const second = await prompt("Add a trunk");
  expect(boardGrantSchema.parse(second.board).grantId).not.toBe(grant.grantId);
  expect(await rpc(grant, "read")).toMatchObject({ ok: false });
  expect((await open()).access?.mode).toBe("edit");
});
it("forwards a board PNG together with editing access, without creating a saved snapshot", async () => {
  const initial = await open();
  const state = await boards.save(initial.id, 0, {
    ...initial.scene,
    elements: [
      {
        id: "handwriting",
        type: "ink",
        x: 0,
        y: 0,
        width: 30,
        height: 20,
        version: 1,
        props: {
          points: [
            [0, 0, 0.5],
            [30, 20, 0.5],
          ],
          color: "#243044",
          size: 5,
          pressure: true,
          w: 30,
          h: 20,
        },
      },
    ],
  });
  const uploadId = await upload();
  const response = await post("prompt", {
    boardId: state.id,
    revision: state.revision,
    text: "Finish the sentence",
    requestId: randomUUID(),
    uploadId,
  });
  expect(response.status).toBe(200);
  const command = requireValue(
    frames.filter((f) => f.type === "command" && f.action === "send").at(-1),
  );
  expect(command.attachments).toEqual([uploadId]);
  expect(command.text).toBe("Finish the sentence");
  const grant = boardGrantSchema.parse(command.board);
  expect(grant).toMatchObject({
    boardId: state.id,
    mode: "edit",
    revision: state.revision,
  });
  expect(await rpc(grant, "activate")).toMatchObject({ ok: true });
  expect(await rpc(grant, "read")).toMatchObject({
    ok: true,
    data: { elements: [{ type: "ink" }] },
  });
  expect((await open()).snapshots).toHaveLength(0);
});
it.each(["non-PNG", "unknown", "corrupt"])(
  "rejects %s visual context without forwarding or granting",
  async (kind) => {
    const initial = await open();
    const state = await boards.save(initial.id, 0, {
      ...initial.scene,
      elements: [
        {
          id: "ink",
          type: "ink",
          x: 0,
          y: 0,
          width: 30,
          height: 20,
          version: 1,
          props: {
            points: [
              [0, 0, 0.5],
              [30, 20, 0.5],
            ],
            color: "#243044",
            size: 5,
            pressure: true,
            w: 30,
            h: 20,
          },
        },
      ],
    });
    let uploadId: string | undefined;
    if (kind === "non-PNG") {
      uploadId = randomUUID() + ".jpg";
    }
    if (kind === "unknown") {
      uploadId = randomUUID() + ".png";
    }
    if (kind === "corrupt") {
      uploadId = await upload();
      await writeFile(join(directory, "uploads", uploadId), "broken", {
        mode: 0o600,
      });
    }
    const response = await post("prompt", {
      boardId: state.id,
      revision: state.revision,
      text: "Read this",
      requestId: randomUUID(),
      uploadId,
    });
    expect(response.status).toBe(400);
    expect((await open()).access).toBeNull();
    expect((await open()).snapshots).toHaveLength(0);
    expect(frames.filter((f) => f.type === "command")).toHaveLength(0);
  },
);
it("rejects a visual prompt for an old revision, and revokes its grant on a failed ACK", async () => {
  const state = await open();
  const uploadId = await upload();
  const value = {
    boardId: state.id,
    revision: 0,
    text: "Read this",
    requestId: randomUUID(),
    uploadId,
  };
  await boards.save(state.id, 0, { ...state.scene, background: "#123456" });
  expect((await post("prompt", value)).status).toBe(409);
  expect(frames.filter((f) => f.type === "command")).toHaveLength(0);
  acceptSend = false;
  expect((await post("prompt", { ...value, revision: 1, requestId: randomUUID() })).status).toBe(
    409,
  );
  expect((await open()).access).toBeNull();
  expect((await open()).snapshots).toHaveLength(0);
  expect(
    (await readdir(join(directory, "boards"))).filter((name) => name.endsWith(".snapshot.json")),
  ).toEqual([]);
});
it("whiteboard prompts reject foreign/stale/changed/unsupported targets, blanks and invalid attachments", async () => {
  const state = await open();
  const valid = {
    boardId: state.id,
    revision: 0,
    text: "Draw",
    requestId: randomUUID(),
  };
  expect((await post("prompt", valid, "https://foreign.invalid")).status).toBe(403);
  expect((await post("prompt", { ...valid, boardId: "a".repeat(64) })).status).toBe(403);
  expect(
    (
      await post("prompt", {
        ...valid,
        target: { ...targetOf(snapshot), epoch: randomUUID() },
      })
    ).status,
  ).toBe(409);
  expect((await post("prompt", { ...valid, revision: 99 })).status).toBe(409);
  expect((await post("prompt", { ...valid, text: " " })).status).toBe(400);
  expect((await post("prompt", { ...valid, attachments: ["/not-an-upload"] })).status).toBe(400);
  snapshot = { ...snapshot, seq: 2, capabilities: undefined };
  writeFrame(socket, snapshot);
  await vi.waitFor(() => expect(bridge.current(agent).snapshot.seq).toBe(2));
  expect((await post("prompt", valid)).status).toBe(409);
  expect((await open()).access).toBeNull();
  expect(frames.filter((f) => f.type === "command")).toHaveLength(0);
});
it("rejected whiteboard-mode forwarding revokes access and does not create a snapshot", async () => {
  const state = await open();
  acceptSend = false;
  expect(
    (
      await post("prompt", {
        boardId: state.id,
        revision: 0,
        text: "Draw",
        requestId: randomUUID(),
      })
    ).status,
  ).toBe(409);
  expect((await open()).access).toBeNull();
  expect((await open()).snapshots).toHaveLength(0);
});
it("image sends retain immutable snapshots without granting tools", async () => {
  const state = await open();
  const sent = await send("image", state);
  expect(sent.response.status).toBe(200);
  expect(await sent.response.json()).toMatchObject({
    id: sent.requestId,
    outcome: "invoked",
  });
  expect(sent.command?.board).toBeUndefined();
  expect(
    (
      await post("send", {
        boardId: state.id,
        revision: 0,
        uploadId: await upload(),
        mode: "edit",
        text: "Draw",
        requestId: randomUUID(),
      })
    ).status,
  ).toBe(400);
  const fresh = await open();
  expect(fresh.access).toBeNull();
  expect(fresh.snapshots).toHaveLength(1);
  const capture = fresh.snapshots[0];
  const url = `/api/boards/${state.id}/snapshots/${capture.id}`;
  expect(Buffer.from(await (await fetch(base + url + ".png")).arrayBuffer())).toEqual(png);
  await post("save", {
    boardId: state.id,
    baseRevision: 0,
    scene: { ...state.scene, background: "#123456" },
  });
  const json = snapshotReplySchema.parse(await (await fetch(base + url + ".json")).json());
  expect(json.scene.background).toBe("#ffffff");
  const forged = {
    boardId: state.id,
    grantId: randomUUID(),
    mode: "edit" as const,
    revision: 0,
  };
  expect(await rpc(forged, "activate")).toMatchObject({ ok: false });
});
it("forwards image-only composer prompts with their revision and pin", async () => {
  const { id: boardId, revision } = await open();
  const attachments = [await upload(), await upload()];
  const requestId = randomUUID();
  expect(
    (await post("prompt", { boardId, revision, requestId, text: "", attachments })).status,
  ).toBe(200);
  expect(frames).toContainEqual(
    expect.objectContaining({
      action: "send",
      text: "",
      attachments,
      board: expect.objectContaining({ boardId, lifetime: "connection" }),
    }),
  );
});
it("agent edits work without a browser and stale revisions/revoked grants fail closed", async () => {
  const state = await open();
  const sent = await send("edit", state);
  expect(sent.response.status).toBe(200);
  const grant = boardGrantSchema.parse(requireValue(sent.command).board);
  expect((await open()).access).toMatchObject({
    state: "pending",
    mode: "edit",
  });
  expect(await rpc(grant, "read")).toMatchObject({ ok: false });
  expect(await rpc(grant, "activate")).toMatchObject({ ok: true });
  const operationId = randomUUID();
  const input = {
    baseRevision: 0,
    operationId,
    operations: [
      {
        op: "create" as const,
        id: "agent-box",
        kind: "rectangle" as const,
        x: 100,
        y: 200,
      },
    ],
  };
  expect(await rpc(grant, "apply", input)).toMatchObject({
    ok: true,
    data: { revision: 1 },
  });
  expect(await rpc(grant, "apply", input)).toMatchObject({
    ok: true,
    data: { revision: 1 },
  });
  expect(await rpc(grant, "apply", { ...input, operationId: randomUUID() })).toMatchObject({
    ok: false,
  });
  expect((await open()).scene.elements).toMatchObject([{ id: "agent-box", x: 100, y: 200 }]);
  const next = await send("edit", await open());
  expect(await rpc(grant, "read")).toMatchObject({ ok: false });
  const nextGrant = boardGrantSchema.parse(requireValue(next.command).board);
  expect(await rpc(nextGrant, "activate")).toMatchObject({ ok: true });
  expect(await rpc(nextGrant, "read")).toMatchObject({
    ok: true,
    data: { revision: 1 },
  });
});
it("merges agent additions and unchanged-target edits after human saves, but rejects changed targets", async () => {
  const initial = await open();
  expect(
    (
      await post("save", {
        boardId: initial.id,
        baseRevision: 0,
        scene: {
          ...initial.scene,
          elements: [
            {
              id: "human-box",
              type: "primitive",
              kind: "rectangle",
              version: 1,
              props: defaultPrimitiveProps(),
              x: 0,
              y: 0,
              width: 30,
              height: 40,
            },
          ],
        },
      })
    ).status,
  ).toBe(200);
  const sent = await send("edit", await open());
  const grant = boardGrantSchema.parse(requireValue(sent.command).board);
  expect(await rpc(grant, "activate")).toMatchObject({ ok: true });
  expect(await rpc(grant, "read")).toMatchObject({
    ok: true,
    data: { revision: 1 },
  });
  const before = await open();
  expect(
    (
      await post("save", {
        boardId: before.id,
        baseRevision: 1,
        scene: {
          ...before.scene,
          elements: [
            ...before.scene.elements,
            {
              id: "handwriting",
              type: "ink",
              x: 10,
              y: 10,
              width: 10,
              height: 10,
              version: 1,
              props: {
                points: [
                  [0, 0, 0.5],
                  [10, 10, 0.5],
                ],
                color: "#243044",
                size: 5,
                pressure: true,
                w: 10,
                h: 10,
              },
            },
          ],
        },
      })
    ).status,
  ).toBe(200);
  expect(
    await rpc(grant, "apply", {
      baseRevision: 1,
      operationId: randomUUID(),
      operations: [
        { op: "create", id: "agent-box", kind: "rectangle", x: 100, y: 100 },
        { op: "update", id: "human-box", x: 50 },
      ],
    }),
  ).toMatchObject({ ok: true, data: { revision: 3 } });
  const merged = await open();
  expect(merged.scene.elements.map((e: { id: string }) => e.id)).toEqual([
    "human-box",
    "handwriting",
    "agent-box",
  ]);
  expect(await rpc(grant, "read")).toMatchObject({
    ok: true,
    data: { revision: 3 },
  });
  expect(
    (
      await post("save", {
        boardId: merged.id,
        baseRevision: 3,
        scene: {
          ...merged.scene,
          elements: merged.scene.elements.map((e: { id: string }) =>
            e.id === "human-box" ? { ...e, x: 99 } : e,
          ),
        },
      })
    ).status,
  ).toBe(200);
  expect(
    await rpc(grant, "apply", {
      baseRevision: 3,
      operationId: randomUUID(),
      operations: [
        { op: "create", id: "must-not-appear", kind: "rectangle", x: 0, y: 0 },
        { op: "delete", id: "human-box" },
      ],
    }),
  ).toMatchObject({
    ok: true,
    data: {
      applied: ["must-not-appear"],
      skipped: [{ id: "human-box", reason: expect.stringContaining("changed") }],
    },
  });
  expect((await open()).revision).toBe(5);
  expect((await open()).scene.elements).toHaveLength(4);
});

it("preserves pinned access on settlement but not capability loss, epoch change or disconnect", async () => {
  const first = await send("edit", await open());
  const grant = boardGrantSchema.parse(requireValue(first.command).board);
  await rpc(grant, "activate");
  writeFrame(socket, { ...snapshot, seq: 2, busy: true });
  await vi.waitFor(() => expect(bridge.current(agent).snapshot.busy).toBe(true));
  writeFrame(socket, { ...snapshot, seq: 3 });
  await vi.waitFor(() => expect(bridge.current(agent).snapshot.seq).toBe(3));
  expect(await rpc(grant, "read")).toMatchObject({ ok: true });
  snapshot = { ...snapshot, seq: 4, capabilities: undefined };
  writeFrame(socket, snapshot);
  await vi.waitFor(() => expect(bridge.current(agent).snapshot.seq).toBe(4));
  expect(await rpc(grant, "read")).toMatchObject({ ok: false });
  expect((await send("edit", await open())).response.status).toBe(409);
  snapshot = { ...snapshot, seq: 5, capabilities: { boards: true } };
  writeFrame(socket, snapshot);
  await vi.waitFor(() => expect(bridge.current(agent).snapshot.seq).toBe(5));
  const next = await send("edit", await open());
  const secondGrant = boardGrantSchema.parse(requireValue(next.command).board);
  await rpc(secondGrant, "activate");
  snapshot = { ...snapshot, seq: 1, epoch: randomUUID() };
  writeFrame(socket, snapshot);
  await vi.waitFor(async () => expect((await open()).access).toBeNull());
  const last = await send("edit", await open());
  const lastGrant = boardGrantSchema.parse(requireValue(last.command).board);
  await rpc(lastGrant, "activate");
  socket.destroy();
  await vi.waitFor(async () => expect((await boards.read(lastGrant.boardId)).access).toBeNull());
});
it("rejects a failed forwarding ACK without retaining permission, and sends board invalidations over SSE", async () => {
  const state = await open();
  const query = new URLSearchParams(targetOf(snapshot));
  const abort = new AbortController();
  const events = await fetch(`${base}/api/agents/w1:p1/board/events?${query}`, {
    signal: abort.signal,
  });
  expect(events.headers.get("content-type")).toBe("text/event-stream");
  const reader = requireValue(events.body).getReader();
  const first = await reader.read();
  expect(new TextDecoder().decode(first.value)).toContain('"type":"changed"');
  const save = await post("save", {
    boardId: state.id,
    baseRevision: 0,
    scene: { ...state.scene, background: "#123456" },
  });
  expect(save.status).toBe(200);
  const changed = await reader.read();
  expect(new TextDecoder().decode(changed.value)).toContain('"revision":1');
  abort.abort();
  await reader.cancel().catch(() => {});
  acceptSend = false;
  const rejected = await send("edit", await open());
  expect(rejected.response.status).toBe(409);
  expect((await open()).access).toBeNull();
});

import { defaultPrimitiveProps } from "../../packages/pi-live-chat/primitiveProtocol.js";
import { chmod, link, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BoardElement,
  BoardGrant,
  BoardOperation,
  BoardRequest,
  BoardScene,
  BoardTarget,
} from "../../packages/pi-live-chat/boardProtocol.js";
import { boardSceneSchema } from "../../packages/pi-live-chat/boardProtocol.js";
import { BoardDisk } from "./disk.js";
import { BoardError, BoardStore } from "./storage.js";

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const blank = (): BoardScene => ({
  engine: "react-flow",
  elements: [],
  files: {},
  background: "#ffffff",
});
const rectangle = (id = "rect"): BoardElement => ({
  id,
  type: "primitive",
  kind: "rectangle",
  props: defaultPrimitiveProps(),
  x: 1,
  y: 2,
  width: 30,
  height: 40,
  version: 1,
});
const target = (): BoardTarget => ({
  runtime: randomUUID(),
  epoch: randomUUID(),
  sessionId: "session",
});
const create = (id = "new"): BoardOperation => ({
  op: "create",
  id,
  kind: "rectangle",
  x: 10,
  y: 20,
});
let directory: string;
let store: BoardStore;
let boardId: string;
let owner: BoardTarget;
const validate = () => undefined;
function denied() {
  throw new BoardError(403, "stale target");
}
function request(
  grant: BoardGrant,
  action: BoardRequest["action"],
  fields: Partial<BoardRequest> = {},
): BoardRequest {
  return {
    type: "board-request",
    id: randomUUID(),
    target: owner,
    grantId: grant.grantId,
    boardId,
    action,
    includeImage: false,
    ...fields,
  };
}
async function active(mode: "read" | "edit" = "edit", observe = true): Promise<BoardGrant> {
  const grant = store.grant(boardId, owner, mode, (await store.read(boardId)).revision);
  await store.handle(request(grant, "activate"), validate);
  if (observe) {
    await store.handle(request(grant, "read"), validate);
  }
  return grant;
}
function apply(
  grant: BoardGrant,
  operations: Array<BoardOperation> = [create()],
  baseRevision = 0,
  operationId = randomUUID(),
): BoardRequest {
  return request(grant, "apply", { operations, baseRevision, operationId });
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "fb-boards-"));
  store = new BoardStore(directory);
  owner = target();
  boardId = (await store.open("session-key")).id;
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  store.close();
  await rm(directory, { recursive: true, force: true });
});

it.each([undefined, "excalidraw"])(
  "refuses stored legacy engine %s without overwriting data",
  async (engine) => {
    const state = await store.read(boardId);
    expect(state.scene.engine).toBe("react-flow");
    const path = join(directory, `${boardId}.json`);
    const bytes = JSON.stringify({ ...state, scene: { ...state.scene, engine } });
    await writeFile(path, bytes, { mode: 0o600 });
    await expect(store.open("session-key")).rejects.toMatchObject({ status: 410 });
    await expect(store.save(boardId, 0, blank())).rejects.toMatchObject({ status: 410 });
    expect(await readFile(path, "utf8")).toBe(bytes);
  },
);

it("keeps an ordered directory across restarts and deletes the conversation's tab data", async () => {
  const key = JSON.stringify(["/herdr", "session"]);
  const root = await store.open(key);
  const [a, b] = await Promise.all(
    ["A", "B"].map((title) => store.changeTab(key, title, undefined, validate)),
  );
  await store.changeTab(key, "Overview renamed", root.id, validate);
  for (const tab of [a, b]) {
    await store.open(key, validate, tab.id);
  }
  store.close();
  store = new BoardStore(directory);
  expect((await store.listTabs(key)).map((t) => t.title)).toEqual(["Overview renamed", "A", "B"]);
  expect(await store.deleteConversation("session", key)).toEqual(
    expect.arrayContaining([root.id, a.id, b.id]),
  );
  expect(await readdir(directory)).not.toContain(`${root.id}.tabs.json`);
  await expect(store.read(a.id)).rejects.toThrow("not found");
});
it("removes only the chosen tab and snapshots; deleted and lazy IDs cannot reopen after restart", async () => {
  const key = "session-key";
  const keep = await store.changeTab(key, "Keep", undefined, validate);
  const lazy = await store.changeTab(key, "Never opened", undefined, validate);
  const preserved = await store.open(key, validate, keep.id);
  const snapshot = await store.capture(boardId, 0, png);
  await store.deleteTab(key, lazy.id, validate);
  expect(await store.deleteTab(key, boardId, validate)).toEqual({
    deletedBoardId: boardId,
    nextBoardId: keep.id,
  });
  expect(await readdir(directory)).not.toContain(`${boardId}.${snapshot.id}.snapshot.json`);
  await expect(store.readSnapshot(boardId, snapshot.id)).rejects.toMatchObject({ status: 404 });
  store.close();
  store = new BoardStore(directory);
  for (const id of [boardId, lazy.id]) {
    await expect(store.open(key, validate, id)).rejects.toMatchObject({ status: 403 });
    await expect(store.deleteTab(key, id, validate)).rejects.toMatchObject({ status: 403 });
  }
  expect(await store.open(key)).toEqual(preserved);
  const last = await store.deleteTab(key, keep.id, validate);
  expect(last.nextBoardId).not.toBe(keep.id);
  expect(await store.open(key)).toMatchObject({
    id: last.nextBoardId,
    scene: blank(),
    revision: 0,
  });
});

it("rejects single-board deletion without active collection edit authority or explicit ownership", async () => {
  const key = "session-key";
  const fields = { selectedBoardId: boardId };
  const standalone = await active("edit");
  await expect(store.handle(request(standalone, "delete", fields), validate)).rejects.toThrow(
    "directory access",
  );
  for (const mode of ["read", "edit"] as const) {
    const grant = store.grant(boardId, owner, mode, 0, "request", { key, pinned: true });
    await expect(store.handle(request(grant, "delete", fields), validate)).rejects.toThrow(
      "not active",
    );
    await store.handle(request(grant, "activate"), validate);
    if (mode === "read") {
      await expect(store.handle(request(grant, "delete", fields), validate)).rejects.toThrow(
        "read-only",
      );
    } else {
      await expect(store.handle(request(grant, "delete"), validate)).rejects.toThrow();
      await expect(
        store.handle(request(grant, "delete", { selectedBoardId: "c".repeat(64) }), validate),
      ).rejects.toThrow("does not belong");
    }
    store.revoke(grant.grantId);
    await expect(store.handle(request(grant, "delete", fields), validate)).rejects.toThrow(
      "revoked",
    );
  }
  expect(await store.listTabs(key)).toHaveLength(1);
});

it("never borrows observations or operation receipts from another tab", async () => {
  const key = "session-key";
  const tab = await store.changeTab(key, "Other", undefined, validate);
  await store.open(key, validate, tab.id);
  const scene = { ...blank(), elements: [rectangle()] };
  for (const id of [boardId, tab.id]) {
    await store.save(id, 0, scene, validate);
  }
  const grant = store.grant(boardId, owner, "edit", 1, "request", { key, pinned: true });
  await store.handle(request(grant, "activate"), validate);
  await store.handle(request(grant, "read"), validate);
  const update = apply(grant, [{ op: "update", id: "rect", x: 7 }], 1);
  expect(
    await store.handle({ ...update, action: "apply-tab", selectedBoardId: tab.id }, validate),
  ).toMatchObject({ applied: [], skipped: [{ id: "rect" }] });
  await expect(store.handle(update, validate)).rejects.toThrow("different content");
  expect((await store.read(tab.id)).scene).toEqual(scene);
});

it("requires collection edit access and never treats a missing rename target as create", async () => {
  const key = "session-key";
  const rename = { selectedBoardId: boardId, title: "New" };
  const standalone = await active("edit");
  await expect(store.handle(request(standalone, "rename", rename), validate)).rejects.toMatchObject(
    { status: 403 },
  );
  for (const mode of ["read", "edit"] as const) {
    const grant = store.grant(boardId, owner, mode, 0, "request", { key, pinned: true });
    await store.handle(request(grant, "activate"), validate);
    if (mode === "read") {
      await expect(store.handle(request(grant, "rename", rename), validate)).rejects.toThrow(
        "read-only",
      );
    } else {
      await expect(
        store.handle(request(grant, "rename", { title: "New" }), validate),
      ).rejects.toThrow();
      await expect(
        store.handle(request(grant, "rename", { ...rename, title: " " }), validate),
      ).rejects.toThrow();
    }
    store.revoke(grant.grantId);
    await expect(store.handle(request(grant, "rename", rename), validate)).rejects.toMatchObject({
      status: 403,
    });
  }
  expect((await store.listTabs(key)).map((t) => t.title)).toEqual(["Overview"]);
});

it("serves an authorized catalog with read-only grants", async () => {
  const grant = await active("read");
  const result = await store.handle(request(grant, "catalog"), validate);
  expect(result).toMatchObject({
    engine: "react-flow",
    components: expect.arrayContaining([expect.objectContaining({ id: "card" })]),
    propsSchema: { type: "object" },
  });
  store.revoke(grant.grantId);
  await expect(store.handle(request(grant, "catalog"), validate)).rejects.toThrow();
});

it("authorizes primitive discovery/edits, preserves stale human edits, and persists/replays safely", async () => {
  boardId = (await store.open("primitive-flow", validate)).id;
  const readOnly = await active("read");
  expect(await store.handle(request(readOnly, "catalog"), validate)).toMatchObject({
    primitives: {
      kinds: ["line", "rectangle", "ellipse", "path", "text"],
      drawingSchema: { type: "object" },
    },
  });
  const createPath: BoardOperation = {
    op: "create",
    id: "curve",
    kind: "path",
    x: 10,
    y: 20,
    drawing: {
      commands: [
        ["M", 0, 0],
        ["C", 10, 100, 90, 0, 100, 100],
      ],
    },
  };
  await expect(store.handle(apply(readOnly, [createPath]), validate)).rejects.toThrow();
  const grant = await active();
  const write = apply(grant, [createPath]);
  const result = await store.handle(write, validate);
  expect(result).toMatchObject({ revision: 1, applied: ["curve"] });
  expect(await store.handle(write, validate)).toEqual(result);
  expect(await store.handle(request(grant, "read"), validate)).toMatchObject({
    elements: [
      {
        type: "primitive",
        kind: "path",
        drawing: {
          commands: [
            ["M", 0, 0],
            ["C", 10, 100, 90, 0, 100, 100],
          ],
        },
      },
    ],
  });
  const human = await store.read(boardId);
  human.scene.elements[0].width = 300;
  human.scene.elements[0].version = 2;
  await store.save(boardId, 1, human.scene);
  expect(
    await store.handle(apply(grant, [{ op: "update", id: "curve", width: 400 }], 1), validate),
  ).toMatchObject({ applied: [], skipped: [{ id: "curve" }] });
  await store.handle(request(grant, "read"), validate);
  expect(
    await store.handle(
      apply(grant, [{ op: "update", id: "curve", drawing: { stroke: "#abcdef" } }], 2),
      validate,
    ),
  ).toMatchObject({ applied: ["curve"] });
  store.close();
  store = new BoardStore(directory);
  expect((await store.read(boardId)).scene.elements[0]).toMatchObject({
    type: "primitive",
    width: 300,
    props: { stroke: "#abcdef" },
  });
});

it("requires automatic flow relation observations, keeps independent groups and validates final graphs", async () => {
  boardId = (await store.open("flow", validate)).id;
  const grant = await active();
  const nodes: Array<BoardOperation> = ["a", "b"].map((id) => ({
    op: "create",
    id,
    kind: "card",
    x: 0,
    y: 0,
  }));
  await store.handle(apply(grant, nodes), validate);
  const connection: BoardOperation = {
    op: "create",
    id: "edge",
    kind: "connection",
    source: "a",
    target: "b",
    x: 0,
    y: 0,
  };
  expect(await store.handle(apply(grant, [connection], 1), validate)).toMatchObject({
    revision: 1,
    applied: [],
    skipped: [{ id: "edge" }],
  });
  await store.handle(request(grant, "read"), validate);
  const edgeRequest = apply(grant, [connection], 1);
  const edgeResult = await store.handle(edgeRequest, validate);
  expect(edgeResult).toMatchObject({ revision: 2, applied: ["edge"] });
  expect(await store.handle(edgeRequest, validate)).toEqual(edgeResult);
  await store.handle(request(grant, "read"), validate);
  const state = await store.read(boardId);
  state.scene.elements[1].x = 80;
  await store.save(boardId, 2, state.scene);
  const grouped: Array<BoardOperation> = [
    { op: "update", id: "a", x: 20, groupId: "related" },
    { op: "create", id: "grouped", kind: "card", x: 0, y: 0, groupId: "related" },
    { op: "create", id: "independent", kind: "comment", x: 0, y: 0 },
  ];
  expect(await store.handle(apply(grant, grouped, 2), validate)).toMatchObject({
    applied: ["independent"],
    skipped: [{ id: "a" }, { id: "grouped" }],
  });
  await store.handle(request(grant, "read"), validate);
  const revision = (await store.read(boardId)).revision;
  await expect(
    store.handle(apply(grant, [{ op: "delete", id: "a" }], revision), validate),
  ).rejects.toThrow();
  expect((await store.read(boardId)).revision).toBe(revision);
  expect(
    await store.handle(
      apply(
        grant,
        [
          { op: "delete", id: "a" },
          { op: "delete", id: "edge" },
        ],
        revision,
      ),
      validate,
    ),
  ).toMatchObject({ applied: ["a", "edge"] });
});

it("does not connect newly created endpoints without a prior read", async () => {
  boardId = (await store.open("atomic-flow", validate)).id;
  const grant = await active();
  const operations: Array<BoardOperation> = [
    { op: "create", id: "a", kind: "card", x: 0, y: 0, groupId: "g" },
    { op: "create", id: "b", kind: "card", x: 0, y: 0, groupId: "g" },
    {
      op: "create",
      id: "edge",
      kind: "connection",
      x: 0,
      y: 0,
      source: "a",
      target: "b",
      groupId: "g",
    },
  ];
  expect(await store.handle(apply(grant, operations), validate)).toMatchObject({
    revision: 0,
    applied: [],
    skipped: [{ id: "a" }, { id: "b" }, { id: "edge" }],
  });
});

it("persists scenes and immutable snapshots across restart without persisting capabilities", async () => {
  expect(boardId).toMatch(/^[a-f0-9]{64}$/);
  expect(BoardStore.idFor("session-key")).toBe(boardId);
  expect(BoardStore.idFor("other-key")).not.toBe(boardId);
  expect((await store.read(boardId)).scene).toEqual(blank());
  const scene = { ...blank(), elements: [rectangle()] };
  await store.save(boardId, 0, scene);
  const snapshot = await store.capture(boardId, 1, png);
  const grant = await active();
  const publicState = await store.read(boardId);
  expect(publicState.access).toMatchObject({ mode: "edit", state: "active" });
  expect(JSON.stringify(publicState)).not.toContain(grant.grantId);
  await store.save(boardId, 1, blank());
  store.close();
  store = new BoardStore(directory);
  expect(await store.open("session-key")).toMatchObject({
    revision: 2,
    scene: blank(),
    access: null,
    snapshots: [snapshot],
  });
  expect(await store.readSnapshot(boardId, snapshot.id)).toEqual({ scene, png, revision: 1 });
  await expect(store.handle(request(grant, "read"), validate)).rejects.toMatchObject({
    status: 403,
  });
  const other = await store.open("other");
  await expect(store.readSnapshot(other.id, snapshot.id)).rejects.toMatchObject({ status: 404 });
});

it("serializes same-revision human saves, and never silently overwrites stale work", async () => {
  const result = await Promise.allSettled([
    store.save(boardId, 0, { ...blank(), elements: [rectangle("one")] }),
    store.save(boardId, 0, { ...blank(), elements: [rectangle("two")] }),
  ]);
  expect(result.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(result.find((r) => r.status === "rejected")).toMatchObject({ reason: { status: 409 } });
  expect((await store.read(boardId)).revision).toBe(1);
  await expect(store.capture(boardId, 0, png)).rejects.toMatchObject({ status: 409 });
  await expect(store.save(boardId, 0, blank())).rejects.toMatchObject({ status: 409 });
});

it("validates grouped operations atomically and emits structured records", async () => {
  const grant = await active();
  await store.handle(
    apply(grant, [
      create("box"),
      { op: "create", id: "label", kind: "text", x: 5, y: 6, drawing: { text: "hello" } },
    ]),
    validate,
  );
  const first = await store.read(boardId);
  expect(first).toMatchObject({ revision: 1, lastAuthor: "agent" });
  expect(first.scene.elements[0]).toMatchObject({
    type: "primitive",
    kind: "rectangle",
    version: 1,
  });
  await store.handle(request(grant, "read"), validate);
  expect(
    await store.handle(
      apply(
        grant,
        [
          { op: "update", id: "box", x: 99, groupId: "related" },
          { op: "delete", id: "missing", groupId: "related" },
        ],
        1,
      ),
      validate,
    ),
  ).toMatchObject({ applied: [], skipped: [{ id: "box" }, { id: "missing" }] });
  expect(await store.read(boardId)).toEqual(first);
  await store.handle(
    apply(
      grant,
      [
        { op: "update", id: "label", drawing: { text: "new label", fontSize: 30 } },
        { op: "delete", id: "box" },
      ],
      1,
    ),
    validate,
  );
  const second = await store.read(boardId);
  expect(second.scene.elements[0]).toMatchObject({ isDeleted: true, version: 2 });
  expect(second.scene.elements[1]).toMatchObject({
    version: 2,
    props: { text: "new label", fontSize: 30 },
  });
});

it("serializes concurrent additions onto the latest board without losing human work", async () => {
  const grant = await active();
  const results = await Promise.allSettled([
    store.handle(apply(grant, [create("one")]), validate),
    store.handle(apply(grant, [create("two")]), validate),
  ]);
  expect(results.every((r) => r.status === "fulfilled")).toBe(true);
  const before = await store.read(boardId);
  await store.save(boardId, 2, {
    ...before.scene,
    elements: [...before.scene.elements, rectangle("human")],
  });
  await store.handle(apply(grant, [create("stale")], 0), validate);
  expect((await store.read(boardId)).scene.elements.map((e) => e.id)).toEqual([
    "one",
    "two",
    "human",
    "stale",
  ]);
});

it.each(["update", "delete"] as const)(
  "allows stale %s of a read shape when only unrelated content changed",
  async (op) => {
    await store.save(boardId, 0, { ...blank(), elements: [rectangle()] });
    const grant = await active();
    await store.handle(request(grant, "read"), validate);
    const before = await store.read(boardId);
    await store.save(boardId, 1, {
      ...before.scene,
      background: "#123456",
      elements: [...before.scene.elements, rectangle("human")],
    });
    await store.handle(
      apply(
        grant,
        [create("new"), op === "update" ? { op, id: "rect", x: 500 } : { op, id: "rect" }],
        1,
      ),
      validate,
    );
    const after = await store.read(boardId);
    expect(after.revision).toBe(3);
    expect(after.scene.background).toBe("#123456");
    expect(after.scene.elements[1]).toEqual(rectangle("human"));
    expect(after.scene.elements[0]).toMatchObject(
      op === "update" ? { x: 500 } : { isDeleted: true },
    );
  },
);

it.each(["update", "delete"] as const)(
  "skips a related group when its %s target changed, then permits a reconsidered edit after rereading",
  async (op) => {
    await store.save(boardId, 0, { ...blank(), elements: [rectangle()] });
    const grant = await active();
    await store.handle(request(grant, "read"), validate);
    // Do not rely on native version counters: arbitrary JSON changes count too.
    await store.save(boardId, 1, { ...blank(), elements: [{ ...rectangle(), x: 42 }] });
    const before = await store.read(boardId);
    const operations: Array<BoardOperation> = [
      create("new"),
      op === "update" ? { op, id: "rect", x: 500 } : { op, id: "rect" },
    ];
    const result = await store.handle(
      apply(
        grant,
        operations.map((op) => ({ ...op, groupId: "related" })),
        1,
      ),
      validate,
    );
    expect(result).toMatchObject({ applied: [], skipped: [{ id: "new" }, { id: "rect" }] });
    expect(await store.read(boardId)).toEqual(before);
    await store.handle(request(grant, "read"), validate);
    await store.handle(apply(grant, operations, 2), validate);
    expect((await store.read(boardId)).revision).toBe(3);
  },
);

it("requires an exact grant-local paginated observation for stale updates", async () => {
  await store.save(boardId, 0, { ...blank(), elements: [rectangle("one"), rectangle("two")] });
  const grant = await active("edit", false);
  await store.handle(request(grant, "read", { offset: 0, limit: 1 }), validate);
  const before = await store.read(boardId);
  await store.save(boardId, 1, { ...before.scene, background: "#123456" });
  expect(
    await store.handle(apply(grant, [{ op: "update", id: "two", x: 10 }], 1), validate),
  ).toMatchObject({ applied: [], skipped: [{ id: "two" }] });
  expect(
    await store.handle(apply(grant, [{ op: "update", id: "one", x: 10 }], 0), validate),
  ).toMatchObject({ applied: [], skipped: [{ id: "one" }] });
  await store.handle(apply(grant, [{ op: "update", id: "one", x: 10 }], 1), validate);
  const replacement = await active();
  expect(
    await store.handle(apply(replacement, [{ op: "delete", id: "two" }], 1), validate),
  ).toMatchObject({ applied: [], skipped: [{ id: "two" }] });
});

it.each(["removed", "deleted"])("rejects edits to a previously read %s shape", async (change) => {
  await store.save(boardId, 0, { ...blank(), elements: [rectangle()] });
  const grant = await active();
  await store.handle(request(grant, "read"), validate);
  await store.save(boardId, 1, {
    ...blank(),
    elements: change === "removed" ? [] : [{ ...rectangle(), isDeleted: true }],
  });
  expect(
    await store.handle(apply(grant, [create(), { op: "delete", id: "rect" }], 1), validate),
  ).toMatchObject({ applied: ["new"], skipped: [{ id: "rect", reason: "already_deleted" }] });
  expect((await store.read(boardId)).revision).toBe(3);
});

it("ignores JSON property order but detects changes made by another agent", async () => {
  await store.save(boardId, 0, { ...blank(), elements: [rectangle()] });
  const grant = await active();
  await store.handle(request(grant, "read"), validate);
  const reordered = boardSceneSchema.shape.elements.element.parse(
    Object.fromEntries(Object.entries(rectangle()).reverse()),
  );
  await store.save(boardId, 1, { ...blank(), elements: [reordered] });
  await store.handle(apply(grant, [{ op: "update", id: "rect", x: 10 }], 1), validate);
  expect(
    await store.handle(apply(grant, [{ op: "delete", id: "rect" }], 1), validate),
  ).toMatchObject({
    applied: [],
    skipped: [{ id: "rect", reason: expect.stringContaining("changed") }],
  });
});

it("checks declared dependencies at commit, skips related groups, and preserves independent additions", async () => {
  await store.save(boardId, 0, { ...blank(), elements: [rectangle()] });
  const grant = await active();
  await store.save(boardId, 1, { ...blank(), elements: [{ ...rectangle(), x: 42 }] });
  const req = apply(
    grant,
    [
      { ...create("dependent"), dependsOn: ["rect"], groupId: "related" },
      { ...create("sibling"), groupId: "related" },
      create("independent"),
      { op: "update", id: "rect", x: 50 },
      { op: "delete", id: "gone" },
    ],
    1,
  );
  const result = await store.handle(req, validate);
  expect(result).toMatchObject({
    revision: 3,
    applied: ["independent"],
    skipped: [
      { id: "dependent", reason: expect.stringContaining("changed") },
      { id: "sibling", reason: expect.stringContaining("group") },
      { id: "rect", reason: expect.stringContaining("changed") },
      { id: "gone", reason: "already_deleted" },
    ],
  });
  expect(await store.handle(req, validate)).toEqual(result);
  expect((await store.read(boardId)).scene.elements.map((e) => e.id)).toEqual([
    "rect",
    "independent",
  ]);
});

it("rejects guessing a current revision without reading the target", async () => {
  await store.save(boardId, 0, { ...blank(), elements: [rectangle()] });
  const grant = await active("edit", false);
  expect(
    await store.handle(apply(grant, [{ op: "delete", id: "rect" }], 1), validate),
  ).toMatchObject({
    revision: 1,
    applied: [],
    skipped: [{ id: "rect", reason: expect.stringContaining("not_read") }],
  });
});

it("reports changed dependencies even for additions and does not commit all-skipped batches", async () => {
  await store.save(boardId, 0, { ...blank(), elements: [rectangle()] });
  const grant = await active();
  await store.save(boardId, 1, { ...blank(), elements: [] });
  const req = apply(grant, [{ ...create(), dependsOn: ["rect"] }], 1);
  const result = await store.handle(req, validate);
  expect(result).toMatchObject({
    revision: 2,
    applied: [],
    skipped: [{ id: "new", reason: "dependency_deleted" }],
  });
  expect(await store.handle(req, validate)).toEqual(result);
  expect((await store.read(boardId)).revision).toBe(2);
});

it("rejects a future revision even for additions", async () => {
  const grant = await active();
  await expect(store.handle(apply(grant, [create()], 1), validate)).rejects.toMatchObject({
    status: 409,
  });
  expect((await store.read(boardId)).revision).toBe(0);
});

it("deduplicates exact operation retries and rejects reused operation IDs with different content", async () => {
  const grant = await active();
  const req = apply(grant);
  const first = await store.handle(req, validate);
  expect(await store.handle({ ...req, id: randomUUID() }, validate)).toEqual(first);
  expect((await store.read(boardId)).revision).toBe(1);
  await expect(
    store.handle({ ...req, operations: [create("different")] }, validate),
  ).rejects.toMatchObject({ status: 409 });
  await store.save(boardId, 1, blank());
  expect(await store.handle(req, validate)).toEqual(first);
  expect((await store.read(boardId)).revision).toBe(2);
});

it("keeps recorded partial outcomes detached from callers", async () => {
  const grant = await active();
  const req = apply(grant, [create(), { op: "delete", id: "gone" }]);
  const first = await store.handle(req, validate);
  if (!("applied" in first) || !("skipped" in first)) {
    throw new Error("Expected apply result");
  }
  first.applied.push("fake");
  first.skipped[0].reason = "fake";
  expect(await store.handle(req, validate)).toMatchObject({
    applied: ["new"],
    skipped: [{ id: "gone", reason: "already_deleted" }],
  });
});

it("bounds the idempotency ledger without evicting old operation IDs for replay", async () => {
  const grant = await active();
  const first = apply(grant);
  const result = await store.handle(first, validate);
  for (let revision = 1; revision < 128; revision++) {
    await store.handle(request(grant, "read"), validate);
    await store.handle(
      apply(grant, [{ op: "update", id: "new", x: revision }], revision),
      validate,
    );
  }
  await expect(
    store.handle(apply(grant, [{ op: "update", id: "new", x: 900 }], 128), validate),
  ).rejects.toThrow("operation limit");
  expect(await store.handle(first, validate)).toEqual(result);
  expect((await store.read(boardId)).revision).toBe(128);
}, 15_000);

it("rejects duplicate shape IDs, duplicate batch targets, and reuse of tombstoned IDs", async () => {
  await expect(
    store.save(boardId, 0, { ...blank(), elements: [rectangle(), rectangle()] }),
  ).rejects.toMatchObject({ status: 400 });
  const grant = await active();
  await expect(store.handle(apply(grant, [create(), create()]), validate)).rejects.toMatchObject({
    status: 400,
  });
  await store.handle(apply(grant), validate);
  await store.handle(request(grant, "read"), validate);
  await store.handle(apply(grant, [{ op: "delete", id: "new" }], 1), validate);
  await expect(store.handle(apply(grant, [create()], 2), validate)).rejects.toMatchObject({
    status: 409,
  });
});

describe("capability lifecycle", () => {
  it("requires activation and an exact grant, board, runtime, epoch, and session", async () => {
    const grant = store.grant(boardId, owner, "edit", 0);
    await expect(store.handle(request(grant, "read"), validate)).rejects.toMatchObject({
      status: 403,
    });
    for (const foreign of [
      target(),
      { ...owner, epoch: randomUUID() },
      { ...owner, sessionId: "other" },
    ]) {
      await expect(
        store.handle(request(grant, "activate", { target: foreign }), validate),
      ).rejects.toMatchObject({ status: 403 });
    }
    await expect(
      store.handle(request(grant, "activate", { boardId: BoardStore.idFor("foreign") }), validate),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      store.handle(request(grant, "activate", { grantId: randomUUID() }), validate),
    ).rejects.toMatchObject({ status: 403 });
    await store.handle(request(grant, "activate"), validate);
    expect(await store.handle(request(grant, "read"), validate)).toMatchObject({
      revision: 0,
      total: 0,
    });
  });

  it("read-only grants cannot apply, and replacement revokes a pending or active grant", async () => {
    const grant = await active("read");
    await expect(store.handle(apply(grant), validate)).rejects.toMatchObject({ status: 403 });
    const replacement = store.grant(boardId, { ...owner, epoch: randomUUID() }, "edit", 0);
    await expect(store.handle(request(grant, "read"), validate)).rejects.toMatchObject({
      status: 403,
    });
    store.revoke(replacement.grantId);
    expect((await store.read(boardId)).access).toBeNull();
  });

  it("keeps activated connection grants without a timer while still expiring unactivated handoffs", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const pending = store.grant(boardId, owner, "edit", 0, "connection");
    vi.advanceTimersByTime(30_000);
    await expect(store.handle(request(pending, "activate"), validate)).rejects.toMatchObject({
      status: 403,
    });
    const grant = store.grant(boardId, owner, "edit", 0, "connection");
    await store.handle(request(grant, "activate"), validate);
    expect((await store.read(boardId)).access).toMatchObject({ expiresAt: null });
    vi.advanceTimersByTime(7 * 24 * 60 * 60_000);
    expect(await store.handle(request(grant, "read"), validate)).toMatchObject({ revision: 0 });
    store.revokeTarget(owner);
    await expect(store.handle(request(grant, "read"), validate)).rejects.toMatchObject({
      status: 403,
    });
  });

  it("expires pending grants after 30 seconds and active grants after 15 minutes without renewing on retries", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const pending = store.grant(boardId, owner, "edit", 0);
    vi.advanceTimersByTime(30_000);
    await expect(store.handle(request(pending, "activate"), validate)).rejects.toMatchObject({
      status: 403,
    });
    const grant = await active();
    const first = await store.handle(request(grant, "activate"), validate);
    vi.advanceTimersByTime(60_000);
    expect(await store.handle(request(grant, "activate"), validate)).toEqual(first);
    vi.advanceTimersByTime(14 * 60_000);
    await expect(store.handle(request(grant, "read"), validate)).rejects.toMatchObject({
      status: 403,
    });
    expect((await store.read(boardId)).access).toBeNull();
  });

  it("validates target identity on all actions, including idempotent retries and revoke", async () => {
    const grant = await active();
    const req = apply(grant);
    await store.handle(req, validate);
    for (const operation of [
      request(grant, "activate"),
      request(grant, "read"),
      req,
      request(grant, "revoke"),
    ]) {
      await expect(store.handle(operation, denied)).rejects.toMatchObject({ status: 403 });
    }
  });

  it("revokeTarget removes that exact target's grants across boards without revoking other targets", async () => {
    const grant = await active();
    const second = await store.open("second");
    const secondGrant = store.grant(second.id, owner, "read", 0);
    const otherTarget = target();
    const otherGrant = store.grant(boardId, otherTarget, "read", 0);
    store.revokeTarget(owner);
    await expect(store.handle(request(grant, "read"), validate)).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      store.handle(request(secondGrant, "activate", { boardId: second.id }), validate),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      store.handle(request(otherGrant, "activate", { target: otherTarget }), validate),
    ).resolves.toMatchObject({ state: "active" });
  });
});

it.each(["revoke", "target", "close"] as const)(
  "invalidates in-flight writes at their final commit authorization: %s",
  async (kind) => {
    const grant = await active();
    const write = vi.spyOn(BoardDisk.prototype, "write");
    write.mockImplementationOnce(async function (this: BoardDisk, name, bytes, check, immutable) {
      write.mockRestore();
      let calls = 0;
      return this.write(
        name,
        bytes,
        () => {
          if (++calls === 2) {
            if (kind === "revoke") {
              store.revoke(grant.grantId);
            } else if (kind === "target") {
              store.revokeTarget(owner);
            } else {
              store.close();
            }
          }
          check();
        },
        immutable,
      );
    });
    await expect(store.handle(apply(grant), validate)).rejects.toMatchObject({
      status: kind === "close" ? 503 : 403,
    });
    store.close();
    store = new BoardStore(directory);
    expect((await store.read(boardId)).revision).toBe(0);
    expect((await readdir(directory)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  },
);

it("revalidates after asynchronous reads and rejects a stale target before editing", async () => {
  const grant = await active();
  let valid = true;
  const read = vi.spyOn(BoardDisk.prototype, "read");
  read.mockImplementationOnce(async function (this: BoardDisk, name, max) {
    read.mockRestore();
    const bytes = await this.read(name, max);
    valid = false;
    return bytes;
  });
  await expect(
    store.handle(apply(grant), () => {
      if (!valid) {
        throw new BoardError(403, "target changed");
      }
    }),
  ).rejects.toMatchObject({ status: 403 });
  expect((await store.read(boardId)).revision).toBe(0);
});

it("revalidates human saves and captures before commit, with no published snapshot on denial", async () => {
  let calls = 0;
  await expect(
    store.save(boardId, 0, blank(), () => {
      if (++calls >= 4) {
        throw new BoardError(403, "revoked");
      }
    }),
  ).rejects.toMatchObject({ status: 403 });
  calls = 0;
  await expect(
    store.capture(boardId, 0, png, () => {
      if (++calls >= 6) {
        throw new BoardError(403, "revoked");
      }
    }),
  ).rejects.toMatchObject({ status: 403 });
  expect(await store.read(boardId)).toMatchObject({ revision: 0, snapshots: [] });
  expect((await readdir(directory)).filter((name) => name.includes("snapshot"))).toEqual([]);
});

it("returns bounded live summaries without full ink paths", async () => {
  await store.save(boardId, 0, {
    ...blank(),
    elements: [
      ...Array.from({ length: 110 }, (_, i) => rectangle(`shape${i}`)),
      { ...rectangle("deleted"), isDeleted: true },
      {
        id: "ink",
        type: "ink",
        x: 0,
        y: 0,
        width: 20,
        height: 20,
        version: 1,
        props: {
          points: [
            [0, 0, 0.5],
            [20, 20, 0.5],
          ],
          color: "#243044",
          size: 5,
          pressure: true,
          w: 20,
          h: 20,
        },
      },
    ],
  });
  const grant = await active("read");
  expect(await store.handle(request(grant, "read"), validate)).toMatchObject({
    revision: 1,
    total: 111,
    offset: 0,
    nextOffset: 100,
  });
  const second = await store.handle(request(grant, "read", { offset: 100 }), validate);
  expect(second).toMatchObject({ nextOffset: null });
  expect(JSON.stringify(second)).not.toContain('"points":');
  await expect(
    store.handle(request(grant, "read", { limit: 101 }), validate),
  ).rejects.toMatchObject({ status: 400 });
});

it("rejects embeddables, URL injection, malformed raster files, missing assets, and oversized scenes", async () => {
  for (const unsafe of [
    { ...rectangle(), type: "embeddable" },
    { ...rectangle(), link: "javascript:alert(1)" },
    { ...rectangle(), customData: { dataURL: "data:image/svg+xml;base64,PHN2Zy8+" } },
    { ...rectangle(), type: "image", fileId: "missing" },
  ]) {
    await expect(store.save(boardId, 0, { ...blank(), elements: [unsafe] })).rejects.toMatchObject({
      status: 400,
    });
  }
  await expect(
    store.save(boardId, 0, {
      ...blank(),
      files: {
        asset: {
          id: "asset",
          mimeType: "image/png",
          dataURL: "data:image/png;base64,PHN2Zy8+",
          created: 1,
        },
      },
    }),
  ).rejects.toMatchObject({ status: 400 });
  await expect(
    store.save(boardId, 0, {
      ...blank(),
      elements: [{ ...rectangle(), text: "x".repeat(12 * 1024 * 1024) }],
    }),
  ).rejects.toMatchObject({ status: 413 });
  expect((await store.read(boardId)).revision).toBe(0);
});

it("detaches save and capture inputs before any asynchronous work", async () => {
  const scene = { ...blank(), elements: [rectangle()] };
  const saving = store.save(boardId, 0, scene);
  scene.elements[0].x = 999;
  await saving;
  expect((await store.read(boardId)).scene.elements[0].x).toBe(1);
  const bytes = Buffer.from(png);
  const capturing = store.capture(boardId, 1, bytes);
  bytes.fill(0);
  const ref = await capturing;
  expect((await store.readSnapshot(boardId, ref.id)).png).toEqual(png);
  await expect(store.capture(boardId, 1, bytes)).rejects.toMatchObject({ status: 400 });
});

it("enforces the explicit snapshot limit without deleting sent revisions", async () => {
  const state = await store.read(boardId);
  state.snapshots = Array.from({ length: 128 }, () => ({
    id: randomUUID(),
    revision: 0,
    createdAt: 1,
  }));
  await writeFile(join(directory, `${boardId}.json`), JSON.stringify(state), { mode: 0o600 });
  await expect(store.capture(boardId, 0, png)).rejects.toThrow("snapshot limit");
  expect((await store.read(boardId)).snapshots).toEqual(state.snapshots);
});

it("reports unsupported and malformed operations rather than ignoring fields", async () => {
  const grant = await active();
  for (const operations of [
    [{ op: "create", id: "bad", kind: "image", x: 0, y: 0 }],
    [{ ...create(), link: "https://example.com" }],
    [{ op: "create", id: "bad", kind: "arrow", x: 0, y: 0 }],
    [{ op: "create", id: "bad", kind: "connection", x: 0, y: 0 }],
  ]) {
    await expect(store.handle({ ...apply(grant), operations }, validate)).rejects.toMatchObject({
      status: 400,
    });
  }
  expect((await store.read(boardId)).revision).toBe(0);
});

it("snapshots notification recipients before listeners add subscriptions", async () => {
  const added = vi.fn();
  const addDuringNotification = () => {
    store.subscribe(boardId, added);
  };
  const unsubscribe = store.subscribe(boardId, addDuringNotification);
  await store.save(boardId, 0, blank());
  expect(added).not.toHaveBeenCalled();
  unsubscribe();
  await store.save(boardId, 1, blank());
  expect(added).toHaveBeenCalledOnce();
});

it("notifies subscriptions for durable saves/captures and grant lifecycle changes", async () => {
  const listener = vi.fn();
  const unsubscribe = store.subscribe(boardId, listener);
  await store.save(boardId, 0, blank());
  await store.capture(boardId, 1, png);
  const grant = store.grant(boardId, owner, "read", 1);
  await store.handle(request(grant, "activate"), validate);
  store.revoke(grant.grantId);
  expect(listener).toHaveBeenCalledTimes(5);
  unsubscribe();
  await store.save(boardId, 1, blank());
  expect(listener).toHaveBeenCalledTimes(5);
});

it("rejects traversal, corrupt data, symlinks, hard links, and unsafe permissions without replacing files", async () => {
  await expect(store.read("../secret")).rejects.toMatchObject({ status: 400 });
  await expect(store.readSnapshot(boardId, "../secret")).rejects.toMatchObject({ status: 400 });
  const path = join(directory, `${boardId}.json`);
  await chmod(path, 0o644);
  await expect(store.read(boardId)).rejects.toThrow("Unsafe");
  await chmod(path, 0o600);
  const linked = join(directory, "linked");
  await link(path, linked);
  await expect(store.read(boardId)).rejects.toThrow("Unsafe");
  await rm(linked);
  await rm(path);
  await writeFile(linked, "sensitive", { mode: 0o600 });
  await symlink(linked, path);
  await expect(store.open("session-key")).rejects.toThrow();
  await rm(path);
  await writeFile(path, "not json", { mode: 0o600 });
  await expect(store.open("session-key")).rejects.toThrow("corrupt");
  await chmod(directory, 0o755);
  await expect(store.read(boardId)).rejects.toThrow("0700");
  await chmod(directory, 0o700);
});

import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { sameTarget } from "../../packages/pi-live-chat/protocol.js";
import {
  MAX_BOARD_BYTES,
  MAX_BOARD_TABS,
  boardTitleSchema,
  MAX_BOARD_PNG_BYTES,
  boardIdSchema,
  boardRequestSchema,
  boardStateSchema,
  boardTargetSchema,
} from "../../packages/pi-live-chat/boardProtocol.js";
import type {
  BoardGrant,
  BoardRequest,
  BoardScene,
  BoardState,
  BoardTab,
  BoardTarget,
} from "../../packages/pi-live-chat/boardProtocol.js";
import { handleSlots } from "../../packages/pi-live-chat/flowHandles.js";
import { flowCatalog, flowComponentPropsSchema } from "../../packages/pi-live-chat/flowProtocol.js";
import { flowDependencies } from "./flowScene.js";
import {
  primitiveKinds,
  primitivePropsSchema,
  defaultPrimitiveProps,
} from "../../packages/pi-live-chat/primitiveProtocol.js";
import { BoardDisk } from "./disk.js";
import { BoardError, requireBoard } from "./errors.js";
import { applyOperations, emptyScene, summarize, validatePng, validateScene } from "./scene.js";

export { BoardError } from "./errors.js";
// Private ownership metadata is not part of the browser's board state.
const storedStateSchema = boardStateSchema.extend({ sessionKey: z.string().optional() });
type StoredState = z.infer<typeof storedStateSchema>;
const sessionKeySchema = z.tuple([z.string(), z.string()]);
const tabEntry = z.object({ token: z.string().uuid().nullable(), title: boardTitleSchema });
const tabEntries = z
  .array(tabEntry)
  .min(1)
  .max(MAX_BOARD_TABS)
  .refine(
    (entries) =>
      !entries.slice(1).some((entry) => entry.token === null) &&
      new Set(entries.map((entry) => entry.token)).size === entries.length,
  );
const childKey = (key: string, token: string) => JSON.stringify([key, "tab", token]);
const snapshotSchema = z.object({
  id: z.string(),
  revision: z.number(),
  createdAt: z.number(),
  png: z.string(),
  scene: z.unknown(),
});
const PENDING_MS = 30_000;
const ACTIVE_MS = 15 * 60_000;
const MAX_SNAPSHOTS = 128;
const MAX_GRANTS = 1024;
const MAX_OPERATIONS = 128;
const MAX_PENDING_IO = 32;
const MAX_STATE_BYTES = MAX_BOARD_BYTES + 64 * 1024;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
type ApplyResult = {
  revision: number;
  operationId: string;
  applied: Array<string>;
  skipped: Array<{ id: string; reason: string }>;
};
type GrantRecord = {
  grant: BoardGrant;
  target: BoardTarget;
  state: "pending" | "active";
  expiresAt: number | null;
  timer?: ReturnType<typeof setTimeout>;
  lifetime: "request" | "connection";
  results: Map<string, { fingerprint: string; result: ApplyResult }>;
  collection?: { key: string; pinned: boolean };
  activityId?: string;
  // Observations of a shape on one board never authorize edits on another.
  observations: Map<string, Map<string, { revision: number; fingerprint: string }>>;
};
const validRevision = (revision: number) =>
  requireBoard(Number.isSafeInteger(revision) && revision >= 0, 400, "Invalid board revision");
const validId = (id: string) =>
  requireBoard(boardIdSchema.safeParse(id).success, 400, "Invalid board ID");

function elementFingerprint(element: BoardScene["elements"][number]): string {
  // Compare all native fields, not just summaries/version counters. Key order
  // is not a drawing change, including inside bindings and custom data.
  const canonical = JSON.stringify(element, (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return value;
    }
    return Object.fromEntries(
      Object.entries(value).sort(([left], [right]) => (left < right ? -1 : Number(left > right))),
    );
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/** One store instance owns a private directory. Scenes are read on demand, never cached. */
export class BoardStore {
  private readonly disk: BoardDisk;
  private readonly queues = new Map<string, Promise<unknown>>();
  private pendingIO = 0;
  private readonly grants = new Map<string, GrantRecord>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private closed = false;

  constructor(directory: string) {
    this.disk = new BoardDisk(directory);
  }

  static idFor(sessionKey: string): string {
    requireBoard(
      typeof sessionKey === "string" &&
        sessionKey.length > 0 &&
        Buffer.byteLength(sessionKey) <= 16 * 1024,
      400,
      "Invalid board session key",
    );
    return createHash("sha256").update(sessionKey).digest("hex");
  }

  private alive(): void {
    requireBoard(!this.closed, 503, "Board store is closed");
  }
  private guard(authorize?: () => void): () => void {
    return () => {
      this.alive();
      authorize?.();
      this.alive();
    };
  }
  private async serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    this.alive();
    validId(id);
    requireBoard(this.pendingIO < MAX_PENDING_IO, 429, "Too many pending board operations");
    this.pendingIO++;
    const previous = this.queues.get(id) ?? Promise.resolve();
    const task = previous
      .catch(() => undefined)
      .then(() => {
        this.alive();
        return work();
      });
    this.queues.set(id, task);
    try {
      return await task;
    } finally {
      this.pendingIO--;
      if (this.queues.get(id) === task) {
        this.queues.delete(id);
      }
    }
  }

  private async load(id: string): Promise<StoredState | null> {
    const bytes = await this.disk.read(`${id}.json`, MAX_STATE_BYTES);
    this.alive();
    if (!bytes) {
      return null;
    }
    try {
      const raw: unknown = JSON.parse(bytes.toString("utf8"));
      const legacy = z
        .object({ scene: z.object({ engine: z.unknown().optional() }) })
        .safeParse(raw);
      if (legacy.success && legacy.data.scene.engine !== "react-flow") {
        throw new BoardError(
          410,
          "Legacy Excalidraw boards are no longer supported. Stored data has not been changed.",
        );
      }
      const parsed = storedStateSchema.safeParse(raw);
      requireBoard(parsed.success, 500, "Invalid stored board");
      const state = parsed.data;
      requireBoard(
        state.id === id &&
          Number.isSafeInteger(state.revision) &&
          state.snapshots.length <= MAX_SNAPSHOTS &&
          new Set(state.snapshots.map((s) => s.id)).size === state.snapshots.length &&
          state.snapshots.every(
            (s) => Number.isSafeInteger(s.revision) && s.revision <= state.revision,
          ),
        500,
        "Invalid stored board metadata",
      );
      state.scene = validateScene(state.scene);
      state.access = null;
      return state;
    } catch (error) {
      if (error instanceof BoardError && error.status === 410) {
        throw error;
      }
      throw new BoardError(500, "Stored board is corrupt or unsafe; refusing to overwrite it");
    }
  }
  private async existing(id: string): Promise<BoardState> {
    const state = await this.load(id);
    requireBoard(state, 404, "Board not found");
    return state;
  }
  private async persist(state: StoredState, authorize: () => void): Promise<void> {
    const bytes = Buffer.from(JSON.stringify({ ...state, access: null }));
    requireBoard(bytes.length <= MAX_STATE_BYTES, 413, "Stored board exceeds size limit");
    await this.disk.write(`${state.id}.json`, bytes, authorize);
  }

  private publicState(state: StoredState): BoardState {
    const publicState: StoredState = { ...state };
    delete publicState.sessionKey;
    this.expire();
    const records = [...this.grants.values()].filter(
      (g) => g.grant.boardId === state.id || g.activityId === state.id,
    );
    // A single public status summarizes possibly several runtimes; no capability
    // token or target identity is ever placed in the browser's board state.
    records.sort(
      (a, b) =>
        Number(b.state === "active") - Number(a.state === "active") ||
        Number(b.grant.mode === "edit") - Number(a.grant.mode === "edit") ||
        (b.expiresAt ?? Number.MAX_SAFE_INTEGER) - (a.expiresAt ?? Number.MAX_SAFE_INTEGER),
    );
    const record = records[0];
    return {
      ...publicState,
      access: record
        ? { mode: record.grant.mode, state: record.state, expiresAt: record.expiresAt }
        : null,
    };
  }
  private notify(id: string): void {
    // Snapshot recipients: subscriptions can change while a listener is running.
    const recipients = Array.from(this.listeners.get(id) ?? []);
    for (const listener of recipients) {
      // Notification consumers cannot undo or turn a durable commit into failure.
      try {
        listener();
      } catch {
        /* Consumers own notification error reporting. */
      }
    }
  }

  private async entries(key: string) {
    const data = await this.disk.read(`${BoardStore.idFor(key)}.tabs.json`, 32 * 1024);
    return data
      ? tabEntries.parse(JSON.parse(data.toString("utf8")))
      : [{ token: null, title: "Overview" }];
  }

  private tabId(key: string, token: string | null) {
    return BoardStore.idFor(token ? childKey(key, token) : key);
  }

  private directoryChannel(key: string) {
    return BoardStore.idFor(JSON.stringify(["board-directory", key]));
  }

  subscribeTabs(key: string, listener: () => void) {
    return this.subscribe(this.directoryChannel(key), listener);
  }

  async listTabs(key: string, authorize?: () => void): Promise<Array<BoardTab>> {
    const check = this.guard(authorize);
    check();
    const entries = await this.entries(key);
    check();
    const working = new Set([...this.grants.values()].map((record) => record.activityId));
    return entries.map(({ title, token }) => {
      const id = this.tabId(key, token);
      return { id, title, agentWorking: working.has(id) };
    });
  }

  async changeTab(
    key: string,
    title: string | undefined,
    id: string | undefined,
    authorize: () => void,
  ) {
    const check = this.guard(authorize);
    check();
    const root = BoardStore.idFor(key);
    return this.serial(this.directoryChannel(key), async () => {
      const entries = await this.entries(key);
      let entry;
      if (id) {
        entry = entries.find((item) => this.tabId(key, item.token) === id);
        requireBoard(entry && title, 403, "Whiteboard does not belong to this conversation");
        entry.title = boardTitleSchema.parse(title);
      } else {
        requireBoard(entries.length < MAX_BOARD_TABS, 409, "Whiteboard tab limit reached");
        entry = {
          token: randomUUID(),
          title: boardTitleSchema.parse(title ?? `Board ${entries.length + 1}`),
        };
        entries.push(entry);
      }
      await this.disk.write(`${root}.tabs.json`, Buffer.from(JSON.stringify(entries)), check);
      this.notify(this.directoryChannel(key));
      return { id: this.tabId(key, entry.token), title: entry.title };
    });
  }

  async ownedKey(key: string, id: string | undefined, authorize: () => void) {
    authorize();
    const entries = await this.entries(key);
    authorize();
    const entry =
      id === undefined ? entries[0] : entries.find((item) => this.tabId(key, item.token) === id);
    if (!entry) {
      throw new BoardError(
        403,
        "Whiteboard does not belong to this conversation.",
        "board_missing",
      );
    }
    return entry.token ? childKey(key, entry.token) : key;
  }

  // Check membership and materialize a lazy scene under the same directory lock
  // as deletion. A delayed open must never recreate a deleted board's files.
  async open(key: string, authorize?: () => void, id?: string) {
    const check = this.guard(authorize);
    return this.serial(this.directoryChannel(key), async () =>
      this.openScene(await this.ownedKey(key, id, check), check),
    );
  }

  async deleteTab(key: string, id: string, authorize: () => void) {
    validId(id);
    const check = this.guard(authorize);
    check();
    return this.serial(this.directoryChannel(key), async () => {
      const entries = await this.entries(key);
      const remaining = entries.filter((entry) => this.tabId(key, entry.token) !== id);
      requireBoard(
        remaining.length < entries.length,
        403,
        "Whiteboard does not belong to this conversation",
      );
      if (!remaining.length) {
        remaining.push({ token: randomUUID(), title: "Overview" });
      }
      return this.serial(id, async () => {
        // Commit membership first. Never reuse the old ID, even for the last tab.
        const snapshots = (await this.disk.names()).filter(
          (name) => name.startsWith(id + ".") && name.endsWith(".snapshot.json"),
        );
        await this.disk.write(
          `${BoardStore.idFor(key)}.tabs.json`,
          Buffer.from(JSON.stringify(remaining)),
          check,
        );
        for (const [grantId, record] of this.grants) {
          if (record.grant.boardId === id) {
            this.revoke(grantId);
          } else {
            record.observations.delete(id);
            if (record.activityId === id) {
              record.activityId = undefined;
            }
          }
        }
        this.notify(this.directoryChannel(key));
        await this.disk.removeSnapshot(`${id}.json`);
        for (const name of snapshots) {
          await this.disk.removeSnapshot(name);
        }
        return { deletedBoardId: id, nextBoardId: this.tabId(key, remaining[0].token) };
      });
    });
  }

  private async openScene(sessionKey: string, check: () => void): Promise<BoardState> {
    check();
    const id = BoardStore.idFor(sessionKey);
    return this.serial(id, async () => {
      check();
      const existing = await this.load(id);
      check();
      if (existing) {
        if (!existing.sessionKey) {
          existing.sessionKey = sessionKey;
          await this.persist(existing, check);
        }
        return this.publicState(existing);
      }
      const state: StoredState = {
        id,
        sessionKey,
        revision: 0,
        scene: emptyScene(),
        updatedAt: Date.now(),
        lastAuthor: "human",
        snapshots: [],
        access: null,
      };
      await this.persist(state, check);
      return this.publicState(state);
    });
  }

  async deleteConversation(
    sessionId: string,
    legacyKey: string,
    sharedBoards: ReadonlySet<string> = new Set(),
    referencedBoards: ReadonlySet<string> = new Set(),
    liveSessions: ReadonlySet<string> = new Set(),
  ): Promise<Array<string>> {
    const names = await this.disk.names();
    const ids = new Set([BoardStore.idFor(legacyKey)]);
    for (const name of names.filter((name) => /^[a-f0-9]{64}\.json$/.test(name))) {
      const id = name.slice(0, 64);
      await this.serial(id, async () => {
        const state = await this.load(id);
        if (!state) {
          return;
        }
        if (!state.sessionKey && id === BoardStore.idFor(legacyKey)) {
          // Even a retained/shared legacy board needs ownership recorded before
          // its original session disappears, so its final reference can clean it up.
          state.sessionKey = legacyKey;
          await this.persist(state, this.guard());
        }
        if (!state.sessionKey) {
          return;
        }
        let raw: unknown;
        try {
          raw = JSON.parse(state.sessionKey);
        } catch {
          return;
        }
        const child = z.tuple([z.string(), z.literal("tab"), z.string().uuid()]).safeParse(raw);
        if (child.success) {
          try {
            raw = JSON.parse(child.data[0]);
          } catch {
            return;
          }
        }
        const key = sessionKeySchema.safeParse(raw);
        requireBoard(BoardStore.idFor(state.sessionKey) === id, 500, "Invalid board ownership");
        if (
          key.success &&
          (key.data[1] === sessionId ||
            (referencedBoards.has(id) && !liveSessions.has(key.data[1])))
        ) {
          ids.add(id);
        }
      });
    }
    const deleted: Array<string> = [];
    for (const id of ids) {
      if (sharedBoards.has(id)) {
        continue;
      }
      await this.serial(id, async () => {
        // Serialize with saves/captures; remove the manifest last so failed cleanup is retryable.
        for (const [grantId, record] of this.grants) {
          if (record.grant.boardId === id) {
            this.revoke(grantId);
          }
        }
        for (const name of await this.disk.names()) {
          if (name.startsWith(`${id}.`) && name !== `${id}.json`) {
            await this.disk.removeSnapshot(name);
          }
        }
        await this.disk.removeSnapshot(`${id}.json`);
        this.notify(id);
        this.listeners.delete(id);
      });
      deleted.push(id);
    }
    return deleted;
  }

  async read(boardId: string): Promise<BoardState> {
    return this.serial(boardId, async () => this.publicState(await this.existing(boardId)));
  }

  async save(
    boardId: string,
    baseRevision: number,
    scene: unknown,
    authorize?: () => void,
  ): Promise<BoardState> {
    const check = this.guard(authorize);
    check();
    validRevision(baseRevision);
    const detached = validateScene(scene);
    return this.serial(boardId, async () => {
      check();
      const state = await this.existing(boardId);
      check();
      if (state.revision !== baseRevision) {
        throw new BoardError(
          409,
          "Board revision conflict; reconcile before saving",
          "board_stale",
        );
      }
      return this.commitScene(state, detached, "human", check);
    });
  }

  private async commitScene(
    state: BoardState,
    scene: BoardScene,
    author: "human" | "agent",
    check: () => void,
  ): Promise<BoardState> {
    requireBoard(state.revision < Number.MAX_SAFE_INTEGER, 409, "Board revision limit reached");
    const next: BoardState = {
      ...state,
      scene,
      revision: state.revision + 1,
      updatedAt: Date.now(),
      lastAuthor: author,
    };
    await this.persist(next, check);
    this.notify(state.id);
    return this.publicState(next);
  }

  async capture(
    boardId: string,
    revision: number,
    png: Buffer,
    authorize?: () => void,
  ): Promise<{ id: string; revision: number; createdAt: number }> {
    const check = this.guard(authorize);
    check();
    validRevision(revision);
    validatePng(png);
    const detached = Buffer.from(png);
    return this.serial(boardId, async () => {
      check();
      const state = await this.existing(boardId);
      check();
      requireBoard(
        state.revision === revision,
        409,
        "Board revision conflict; capture the current board",
      );
      requireBoard(
        state.snapshots.length < MAX_SNAPSHOTS,
        409,
        "Board snapshot limit (128) reached",
      );
      const ref = { id: randomUUID(), revision, createdAt: Date.now() };
      const name = `${boardId}.${ref.id}.snapshot.json`;
      const bytes = Buffer.from(
        JSON.stringify({ ...ref, scene: state.scene, png: detached.toString("base64") }),
      );
      await this.disk.write(name, bytes, check, true);
      try {
        check();
        await this.persist({ ...state, snapshots: [...state.snapshots, ref] }, check);
      } catch (error) {
        // A rename may have succeeded even if its directory fsync failed. Never
        // remove a snapshot that the on-disk manifest might already reference.
        try {
          const manifest = await this.disk.read(`${boardId}.json`, MAX_STATE_BYTES);
          const parsed =
            manifest && boardStateSchema.safeParse(JSON.parse(manifest.toString("utf8")));
          if (parsed && parsed.success && !parsed.data.snapshots.some((s) => s.id === ref.id)) {
            await this.disk.removeSnapshot(name);
          }
        } catch {
          /* Leave an inaccessible orphan rather than risk data loss. */
        }
        throw error;
      }
      this.notify(boardId);
      return ref;
    });
  }

  async readSnapshot(
    boardId: string,
    snapshotId: string,
  ): Promise<{ scene: BoardScene; png: Buffer; revision: number }> {
    requireBoard(uuid.test(snapshotId), 400, "Invalid snapshot ID");
    return this.serial(boardId, async () => {
      const state = await this.existing(boardId);
      const ref = state.snapshots.find((s) => s.id === snapshotId);
      requireBoard(ref, 404, "Snapshot not found on this board");
      const bytes = await this.disk.read(
        `${boardId}.${snapshotId}.snapshot.json`,
        MAX_BOARD_BYTES * 3,
      );
      this.alive();
      requireBoard(bytes, 500, "Snapshot data is missing");
      try {
        const data = snapshotSchema.parse(JSON.parse(bytes.toString("utf8")));
        requireBoard(
          data.id === ref.id &&
            data.revision === ref.revision &&
            data.createdAt === ref.createdAt &&
            typeof data.png === "string",
          500,
          "Invalid snapshot metadata",
        );
        const png = Buffer.from(data.png, "base64");
        requireBoard(png.toString("base64") === data.png, 500, "Invalid snapshot encoding");
        validatePng(png);
        return { scene: validateScene(data.scene), png, revision: ref.revision };
      } catch {
        throw new BoardError(500, "Stored snapshot is corrupt or unsafe");
      }
    });
  }

  grant(
    boardId: string,
    target: BoardTarget,
    mode: "read" | "edit",
    revision: number,
    lifetime: "request" | "connection" = "request",
    collection?: GrantRecord["collection"],
  ): BoardGrant {
    this.alive();
    validId(boardId);
    validRevision(revision);
    const parsed = boardTargetSchema.safeParse(target);
    requireBoard(
      parsed.success && (mode === "read" || mode === "edit"),
      400,
      "Invalid board grant",
    );
    this.expire();
    for (const record of this.grants.values()) {
      if (record.grant.boardId === boardId && record.target.runtime === target.runtime) {
        this.revoke(record.grant.grantId);
      }
    }
    requireBoard(this.grants.size < MAX_GRANTS, 429, "Too many board grants");
    const grant: BoardGrant = {
      boardId,
      grantId: randomUUID(),
      mode,
      revision,
    };
    if (lifetime === "connection") {
      grant.lifetime = lifetime;
    }
    const record: GrantRecord = {
      grant,
      target: parsed.data,
      state: "pending",
      lifetime,
      expiresAt: Date.now() + PENDING_MS,
      timer: this.expirationTimer(grant.grantId, PENDING_MS),
      results: new Map(),
      observations: new Map(),
      collection,
    };
    this.grants.set(grant.grantId, record);
    this.notify(boardId);
    return { ...grant };
  }

  private expirationTimer(id: string, delay: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => this.revoke(id), delay);
    timer.unref();
    return timer;
  }
  private expire(): void {
    const now = Date.now();
    for (const [id, record] of this.grants) {
      if (record.expiresAt !== null && record.expiresAt <= now) {
        this.revoke(id);
      }
    }
  }
  private authorized(request: BoardRequest, active: boolean): GrantRecord {
    this.alive();
    this.expire();
    const record = this.grants.get(request.grantId);
    requireBoard(
      record &&
        record.grant.boardId === request.boardId &&
        sameTarget(record.target, request.target),
      403,
      "Board grant is expired, revoked, or does not match this target",
    );
    requireBoard(!active || record.state === "active", 403, "Board grant is not active");
    return record;
  }

  async handle(
    input: unknown,
    validate: () => void,
    render?: (scene: BoardScene) => Promise<Buffer>,
  ) {
    const checkTarget = this.guard(validate);
    checkTarget();
    let encoded: string;
    try {
      encoded = JSON.stringify(input);
    } catch {
      throw new BoardError(400, "Invalid board request");
    }
    requireBoard(
      typeof encoded === "string" && Buffer.byteLength(encoded) <= 512 * 1024,
      413,
      "Board request is too large",
    );
    const parsed = boardRequestSchema.safeParse(JSON.parse(encoded));
    requireBoard(parsed.success, 400, "Invalid board request");
    const wire = parsed.data;
    const targeted = wire.action === "read-tab" || wire.action === "apply-tab";
    requireBoard(!targeted || wire.selectedBoardId, 400, "Missing whiteboard target");
    const request = {
      ...wire,
      action:
        wire.action === "read-tab" ? "read" : wire.action === "apply-tab" ? "apply" : wire.action,
    };
    const needsActive = request.action !== "activate" && request.action !== "revoke";
    const record = this.authorized(request, needsActive);
    const check = () => {
      checkTarget();
      requireBoard(
        this.authorized(request, needsActive) === record,
        403,
        "Board grant was replaced",
      );
      if (
        request.action === "apply" ||
        request.action === "create" ||
        request.action === "rename" ||
        request.action === "delete"
      ) {
        requireBoard(record.grant.mode === "edit", 403, "Board grant is read-only");
      }
    };
    check();
    if (request.action === "revoke") {
      this.revoke(request.grantId);
      return { revoked: true };
    }
    let boardId = request.boardId;
    const collection = record.collection;
    if (request.action === "delete") {
      requireBoard(collection, 403, "Board directory access not granted");
      return this.deleteTab(collection.key, boardIdSchema.parse(request.selectedBoardId), check);
    }
    if (request.action === "list" || request.action === "create" || request.action === "rename") {
      requireBoard(collection, 403, "Board directory access not granted");
      if (request.action === "list") {
        const boards = await this.listTabs(collection.key, check);
        return { count: boards.length, boards, pinnedBoardId: collection.pinned ? boardId : null };
      }
      const tab = await this.changeTab(
        collection.key,
        boardTitleSchema.parse(request.title),
        request.action === "rename" ? boardIdSchema.parse(request.selectedBoardId) : undefined,
        check,
      );
      check();
      if (request.action === "create") {
        record.activityId = tab.id;
        this.notify(this.directoryChannel(collection.key));
      }
      return tab;
    }
    if (request.action === "read" || request.action === "apply") {
      boardId = request.selectedBoardId ?? request.boardId;
      if (!collection) {
        requireBoard(boardId === request.boardId, 403, "Board selection not authorized");
      } else if (request.selectedBoardId && boardId !== request.boardId) {
        await this.open(collection.key, check, boardId);
      } else if (!request.selectedBoardId && !collection.pinned) {
        requireBoard(
          (await this.listTabs(collection.key, check)).length === 1,
          409,
          "Multiple whiteboards. Use board_list and specify a boardId; ask the user if unclear.",
        );
      }
      check();
      if (request.action === "apply" && collection && record.activityId !== boardId) {
        record.activityId = boardId;
        this.notify(this.directoryChannel(collection.key));
      }
    }
    const observedShapes =
      record.observations.get(boardId) ??
      new Map<string, { revision: number; fingerprint: string }>();
    record.observations.set(boardId, observedShapes);
    let reading:
      | {
          summary: ReturnType<typeof summarize>;
          scene?: BoardScene;
          liveIds: Set<string>;
          observations: Array<[string, string]>;
        }
      | undefined;
    const result = await this.serial(boardId, async () => {
      check();
      if (request.action === "apply") {
        requireBoard(
          request.baseRevision !== undefined && request.operationId && request.operations,
          400,
          "Apply requires baseRevision, operationId, and operations",
        );
        validRevision(request.baseRevision);
        const fingerprint = createHash("sha256")
          .update(JSON.stringify([boardId, request.baseRevision, request.operations]))
          .digest("hex");
        const previous = record.results.get(request.operationId);
        if (previous) {
          requireBoard(
            previous.fingerprint === fingerprint,
            409,
            "Operation ID was already used with different content",
          );
          return structuredClone(previous.result);
        }
        // Do not evict IDs and accidentally replay an old operation. A grant
        // that exhausts this bounded retry ledger must be explicitly renewed.
        requireBoard(
          record.results.size < MAX_OPERATIONS,
          409,
          "Grant operation limit reached; request a new grant",
        );
        const state = await this.existing(boardId);
        check();
        requireBoard(
          request.baseRevision <= state.revision,
          409,
          "Board revision is in the future; read the board before editing",
        );
        const elements = new Map(state.scene.elements.map((element) => [element.id, element]));
        const touched = new Set<string>();
        const reasons = new Map<string, string>();
        for (const op of request.operations) {
          requireBoard(
            !touched.has(op.id),
            400,
            "A shape may only be targeted once per operation batch",
          );
          touched.add(op.id);
          const target = elements.get(op.id);
          if (op.op === "create") {
            requireBoard(!target, 409, "Shape ID already exists (including deleted shapes)");
          } else if (!target || target.isDeleted) {
            reasons.set(op.id, op.op === "delete" ? "already_deleted" : "target_deleted");
          }
          const dependencies = new Set([
            ...(op.dependsOn ?? []),
            ...flowDependencies(state.scene, op),
            ...(op.op === "create" ? [] : [op.id]),
          ]);
          for (const id of dependencies) {
            if (reasons.has(op.id)) {
              break;
            }
            const element = elements.get(id);
            const observed = observedShapes.get(id);
            if (!element || element.isDeleted) {
              reasons.set(op.id, "dependency_deleted");
            } else if (observed?.revision !== request.baseRevision) {
              reasons.set(op.id, "target_or_dependency_not_read_at_base_revision");
            } else if (observed.fingerprint !== elementFingerprint(element)) {
              reasons.set(op.id, "target_or_dependency_changed; read again and reconsider");
            }
          }
        }
        const blockedGroups = new Set<string>();
        for (const op of request.operations) {
          if (reasons.has(op.id) && op.groupId) {
            blockedGroups.add(op.groupId);
          }
        }
        for (const op of request.operations) {
          if (op.groupId && blockedGroups.has(op.groupId) && !reasons.has(op.id)) {
            reasons.set(op.id, "related_group_conflict; read again and reconsider");
          }
        }
        const eligible = request.operations.filter((op) => !reasons.has(op.id));
        // A single durable commit contains all eligible groups. Rejected groups
        // have no writes; invalid/unsupported operations still fail closed.
        const next = eligible.length
          ? await this.commitScene(state, applyOperations(state.scene, eligible), "agent", check)
          : state;
        check();
        const result: ApplyResult = {
          revision: next.revision,
          operationId: request.operationId,
          applied: eligible.map((op) => op.id),
          skipped: request.operations.flatMap((op) => {
            const reason = reasons.get(op.id);
            return reason === undefined ? [] : [{ id: op.id, reason }];
          }),
        };
        record.results.set(request.operationId, { fingerprint, result });
        return structuredClone(result);
      }
      const state = await this.existing(boardId);
      check();
      if (request.action === "activate") {
        if (record.state === "pending") {
          clearTimeout(record.timer);
          record.state = "active";
          record.expiresAt = record.lifetime === "connection" ? null : Date.now() + ACTIVE_MS;
          record.timer =
            record.lifetime === "connection"
              ? undefined
              : this.expirationTimer(request.grantId, ACTIVE_MS);
          this.notify(request.boardId);
        }
        // Activation retries do not extend the lease or grant edit privileges.
        return {
          revision: state.revision,
          mode: record.grant.mode,
          state: record.state,
          expiresAt: record.expiresAt,
        };
      }
      if (request.action === "catalog") {
        return {
          engine: state.scene.engine,
          components: flowCatalog,
          connectionHandles: handleSlots,
          propsSchema: z.toJSONSchema(flowComponentPropsSchema),
          primitives: {
            kinds: primitiveKinds,
            drawingSchema: z.toJSONSchema(primitivePropsSchema),
            defaults: defaultPrimitiveProps(),
            guidance:
              "React Flow only. Create kind line/rectangle/ellipse/path/text and set drawing props (not component props). Geometry start/end and path commands use normalized coordinates 0..100 within the element bounds x/y/width/height. Commands are typed tuples M,L,Q,C,Z; first command must be M. Text uses these SVG units by default; an optional textBox [width,height] supplies a proportional viewBox in fontSize units. Text supports explicit newlines, not HTML. No raw SVG, d strings, URLs, attributes, transforms or scripts. Primitives cannot be connection endpoints or boundary children.",
          },
          guidance:
            "Only react-flow boards support these components. Read all parents and connection endpoints before editing; same-batch new endpoints are not supported. Coordinates of children are relative to their boundary. Delete or reparent children and remove connections explicitly when deleting their parent or endpoint. Props are data only; imageId references an existing board file. Read summaries may truncate large props.",
        };
      }
      const summary = summarize(state.scene, state.revision, request.offset, request.limit);
      // Explicit opt-in preserves summary-only reads from already-running older
      // extensions. New tools choose their first-page image default at the caller.
      if (request.includeImage) {
        requireBoard(render, 503, "Whiteboard renderer unavailable; cannot read current image");
      }
      const live = new Map(
        state.scene.elements
          .filter((element) => !element.isDeleted)
          .map((element) => [element.id, element]),
      );
      reading = {
        summary,
        scene: request.includeImage ? structuredClone(state.scene) : undefined,
        liveIds: new Set(live.keys()),
        observations: summary.elements.map((element) => {
          const id = element.id;
          requireBoard(typeof id === "string", 500, "Invalid summary element ID");
          const source = live.get(id);
          requireBoard(source, 500, "Summary element missing from live scene");
          return [id, elementFingerprint(source)];
        }),
      };
      return summary;
    });
    if (!reading) {
      return result;
    }
    const captured = reading;
    let image: { mimeType: "image/png"; data: string } | undefined;
    if (captured.scene) {
      // Render an immutable revision outside the serialized save/commit lane.
      // Opening/saving the board must not wait for a headless browser.
      requireBoard(render, 503, "Whiteboard renderer unavailable; cannot read current image");
      const png = await render(captured.scene);
      check();
      validatePng(png);
      requireBoard(png.length <= MAX_BOARD_PNG_BYTES, 413, "Rendered board PNG exceeds 2 MiB");
      image = { mimeType: "image/png", data: png.toString("base64") };
    }
    await this.serial(boardId, async () => {
      check();
      // Only a successful read may authorize later comparisons. Failed renders
      // must not record observations the model never received.
      for (const id of observedShapes.keys()) {
        if (!captured.liveIds.has(id)) {
          observedShapes.delete(id);
        }
      }
      for (const [id, fingerprint] of captured.observations) {
        observedShapes.set(id, { revision: captured.summary.revision, fingerprint });
      }
    });
    check();
    return image ? { ...captured.summary, image } : captured.summary;
  }

  revoke(grantId: string): void {
    const record = this.grants.get(grantId);
    if (!record) {
      return;
    }
    clearTimeout(record.timer);
    this.grants.delete(grantId);
    record.results.clear();
    record.observations.clear();
    if (record.collection && record.activityId) {
      this.notify(this.directoryChannel(record.collection.key));
    }
    this.notify(record.grant.boardId);
  }
  revokeTarget(target: BoardTarget): void {
    for (const [id, record] of this.grants) {
      if (sameTarget(record.target, target)) {
        this.revoke(id);
      }
    }
  }
  subscribe(boardId: string, listener: () => void): () => void {
    this.alive();
    validId(boardId);
    requireBoard(
      this.listeners.size < 1024 || this.listeners.has(boardId),
      429,
      "Too many board subscriptions",
    );
    const listeners = this.listeners.get(boardId) ?? new Set<() => void>();
    requireBoard(listeners.size < 128, 429, "Too many board listeners");
    listeners.add(listener);
    this.listeners.set(boardId, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) {
        this.listeners.delete(boardId);
      }
    };
  }
  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const id of this.grants.keys()) {
      this.revoke(id);
    }
    this.listeners.clear();
  }
}

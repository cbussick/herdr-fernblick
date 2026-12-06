import { randomUUID } from "node:crypto";
import { chmod, lstat, unlink } from "node:fs/promises";
import { connect, createServer } from "node:net";
import type { Socket } from "node:net";
import { resolve } from "node:path";
import type { Agent } from "../../src/shared/api/contracts.js";
import {
  responseSchema,
  commandSchema,
  COMPACT_TIMEOUT_MS,
  matchesTarget,
  targetOf,
  sameDefaultSelection,
  snapshotSchema,
} from "../../packages/pi-live-chat/protocol.js";
import type {
  DefaultSelection,
  BridgeResponse,
  Command,
  Snapshot,
  Target,
  ThinkingLevel,
} from "../../packages/pi-live-chat/protocol.js";
import {
  privateDirectory,
  processIdentity,
  validateSocket,
} from "../../packages/pi-live-chat/security.js";
import { receiveFrames, writeFrame } from "../../packages/pi-live-chat/transport.js";
import {
  boardRequestSchema,
  boardControlSchema,
} from "../../packages/pi-live-chat/boardProtocol.js";
import type {
  BoardControl,
  BoardScene,
  BoardGrant,
  BoardRequest,
} from "../../packages/pi-live-chat/boardProtocol.js";
import type { BoardImageQuality } from "../../packages/pi-live-chat/boardImageExport.js";
import type { BoardStore } from "../boards/storage.js";
import type { TreePageRequest } from "../../packages/pi-live-chat/treeProtocol.js";

export function boardSessionKey(snapshot: Snapshot) {
  return JSON.stringify([resolve(snapshot.identity.herdrSocket), snapshot.identity.sessionId]);
}

export class LiveChatError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly starting = false,
  ) {
    super(message);
  }
}
interface Peer {
  socket: Socket;
  snapshot?: Snapshot;
  boardGrant?: BoardGrant;
  boardRequests: number;
  boardRun?: { id: string; revoked: boolean; expiresAt: number | null };
}
function hasSnapshot(peer: Peer): peer is Peer & { snapshot: Snapshot } {
  return peer.snapshot !== undefined;
}
// Every non-ACK response confirms exactly one command. Keep this exhaustive so
// new protocol responses cannot silently fall through to navigation validation.
const responseActions = {
  "shutdown-requested": "shutdown",
  "default-saved": "save-default",
  "tree-page": "tree-page",
  tree: "tree",
  skills: "skills",
  "thinking-levels": "thinking-levels",
  "thinking-level-changed": "set-thinking-level",
  models: "models",
  "model-changed": "set-model",
  compacted: "compact",
  navigated: "navigate",
} satisfies Record<Exclude<BridgeResponse["type"], "ack">, Command["action"]>;

interface Pending {
  peer: Peer;
  resolve: (response: BridgeResponse) => void;
  command: Command;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

async function removeStaleSocket(path: string) {
  let before;
  try {
    before = await validateSocket(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
  const refused = await new Promise<boolean>((done, reject) => {
    const probe = connect(path);
    probe.setTimeout(500);
    probe.once("connect", () => {
      probe.destroy();
      done(false);
    });
    probe.once("timeout", () => {
      probe.destroy();
      reject(new Error("Existing Pi socket did not respond"));
    });
    probe.once("error", (error: NodeJS.ErrnoException) => {
      probe.destroy();
      if (error.code === "ECONNREFUSED") {
        done(true);
      } else {
        reject(error);
      }
    });
  });
  if (!refused) {
    throw new Error("Pi socket already in use");
  }
  const after = await lstat(path);
  if (after.ino !== before.ino || after.dev !== before.dev) {
    throw new Error("Pi socket changed during stale check");
  }
  await unlink(path);
}

export class LiveBridge {
  private peers = new Set<Peer>();
  private listeners = new Map<() => void, string | undefined>();
  private pending = new Map<string, Pending>();
  private server = createServer((socket) => this.accept(socket));
  private boards?: BoardStore;
  setBoardStore(boards: BoardStore) {
    this.boards = boards;
  }
  private processResolver?: (agent: Agent, pid: number) => Promise<boolean>;
  setProcessResolver(resolveProcess: (agent: Agent, pid: number) => Promise<boolean>) {
    this.processResolver = resolveProcess;
  }
  private boardAgent?: (pane: string, sessionFile: string) => Promise<Agent>;
  setBoardAgentResolver(resolveAgent: (pane: string, sessionFile: string) => Promise<Agent>) {
    this.boardAgent = resolveAgent;
  }
  private boardRenderer?: (scene: BoardScene, quality?: BoardImageQuality) => Promise<Buffer>;
  async exportBoardImage(scene: BoardScene, quality: BoardImageQuality) {
    if (!this.boardRenderer) {
      throw new LiveChatError(503, "Whiteboard renderer unavailable");
    }
    return this.boardRenderer(scene, quality);
  }
  setBoardRenderer(render: (scene: BoardScene, quality?: BoardImageQuality) => Promise<Buffer>) {
    this.boardRenderer = render;
  }
  private clearBoardAccess(peer: Peer) {
    if (peer.boardRun && !peer.boardRun.revoked) {
      peer.boardRun.revoked = true;
      if (!peer.socket.destroyed) {
        writeFrame(peer.socket, {
          type: "board-run-revoke",
          runId: peer.boardRun.id,
        });
      }
    }
    const grant = peer.boardGrant;
    peer.boardGrant = undefined;
    if (!grant) {
      return;
    }
    this.boards?.revoke(grant.grantId);
    if (!peer.socket.destroyed) {
      writeFrame(peer.socket, { type: "board-revoke", grantId: grant.grantId });
    }
  }
  boardDeleted(id: string, initiator?: Peer) {
    for (const peer of this.peers) {
      if (peer.boardGrant?.boardId === id) {
        if (peer === initiator) {
          // Its successful delete reply retires this lease in the extension.
          peer.boardGrant = undefined;
        } else {
          this.clearBoardAccess(peer);
        }
      }
    }
  }
  private async validateBoardPeer(peer: Peer, target: Target, check: () => void) {
    const snapshot = peer.snapshot;
    if (!snapshot) {
      throw new LiveChatError(403, "Board connection is not current");
    }
    const validate = () => {
      check();
      if (
        !snapshot ||
        !this.boards ||
        !this.peers.has(peer) ||
        peer.socket.destroyed ||
        !peer.snapshot ||
        !matchesTarget(peer.snapshot, target) ||
        [...this.peers].filter((p) => p.snapshot?.identity.pane === snapshot.identity.pane)
          .length !== 1 ||
        resolve(snapshot.identity.herdrSocket) !== resolve(this.herdrSocket)
      ) {
        throw new LiveChatError(403, "Board connection is not current");
      }
    };
    validate();
    const info = await this.inspectProcess(snapshot.identity.pid);
    validate();
    if (
      !info.alive ||
      !info.foreground ||
      info.start !== snapshot.identity.processStart ||
      info.pane !== snapshot.identity.pane ||
      !info.herdrSocket ||
      resolve(info.herdrSocket) !== resolve(this.herdrSocket)
    ) {
      throw new LiveChatError(403, "Board agent process is no longer current");
    }
    if (!this.boardAgent) {
      throw new LiveChatError(503, "Board session validation unavailable");
    }
    const agent = await this.boardAgent(snapshot.identity.pane, snapshot.identity.sessionFile);
    const current = await this.resolve(agent);
    validate();
    if (current !== peer) {
      throw new LiveChatError(403, "Herdr and Pi board sessions do not match");
    }
    return validate;
  }
  private async boardControl(peer: Peer, request: BoardControl) {
    if (++peer.boardRequests > 4) {
      peer.socket.destroy();
      return;
    }
    // Record the boundary synchronously, before asynchronous identity/storage work.
    // A revoked run remains a tombstone: grant retries cannot silently reauthorize it.
    if (
      request.action === "begin" &&
      peer.snapshot &&
      matchesTarget(peer.snapshot, request.target) &&
      peer.boardRun?.id !== request.runId
    ) {
      this.clearBoardAccess(peer);
      peer.boardRun = {
        id: request.runId,
        revoked: false,
        expiresAt: request.lifetime === "connection" ? null : Date.now() + 15 * 60_000,
      };
    }
    if (request.action === "end" && peer.boardRun?.id === request.runId) {
      this.clearBoardAccess(peer);
    }
    const run = peer.boardRun;
    const checkRun = () => {
      if (request.action === "open" || request.action === "end") {
        return;
      }
      if (
        !run ||
        peer.boardRun !== run ||
        run.id !== request.runId ||
        run.revoked ||
        (run.expiresAt !== null && run.expiresAt <= Date.now())
      ) {
        throw new LiveChatError(403, "Whiteboard request ended or was revoked; send a new request");
      }
    };
    try {
      const validate = await this.validateBoardPeer(peer, request.target, () => {
        checkRun();
        if (peer.snapshot?.version !== 2 || !peer.snapshot.capabilities?.boards) {
          throw new LiveChatError(403, "Whiteboard extension capability unavailable");
        }
      });
      const boards = this.boards;
      const snapshot = peer.snapshot;
      if (!boards || !snapshot) {
        throw new LiveChatError(403, "Board connection is not current");
      }
      if ((request.action === "begin" || request.action === "grant") && !run) {
        throw new LiveChatError(403, "Whiteboard request ended or was revoked; send a new request");
      }
      let data:
        | { count: number; boards: Awaited<ReturnType<BoardStore["listTabs"]>> }
        | { expiresAt: number | null; grant?: BoardGrant }
        | { revoked: boolean }
        | { url: string };
      if (request.action === "begin" && run) {
        data = { expiresAt: run.expiresAt };
      } else if (request.action === "list") {
        const tabs = await boards.listTabs(boardSessionKey(snapshot), validate);
        data = { count: tabs.length, boards: tabs };
      } else if (request.action === "end") {
        data = { revoked: true };
      } else {
        let url: URL | undefined;
        if (request.action === "open") {
          const base = process.env.FERNBLICK_PUBLIC_URL;
          if (!base) {
            throw new LiveChatError(
              503,
              "Set FERNBLICK_PUBLIC_URL on the backend to a browser-reachable URL, then retry /whiteboard (especially over SSH).",
            );
          }
          url = new URL(base);
          if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
            throw new LiveChatError(
              503,
              "FERNBLICK_PUBLIC_URL must be an HTTP(S) URL without credentials",
            );
          }
          url.search = new URLSearchParams({
            pane: snapshot.identity.pane,
            session: request.target.sessionId,
            whiteboard: "1",
          }).toString();
          url.hash = "";
        }
        const state = await boards.open(boardSessionKey(snapshot), validate);
        validate();
        if (url) {
          data = { url: url.toString() };
        } else if (run) {
          // Concurrent tool calls share one lease and its idempotence ledger.
          if (!peer.boardGrant) {
            peer.boardGrant = boards.grant(
              state.id,
              request.target,
              "edit",
              state.revision,
              run.expiresAt === null ? "connection" : "request",
              { key: boardSessionKey(snapshot), pinned: false },
            );
            await boards.handle(
              {
                type: "board-request",
                id: randomUUID(),
                target: request.target,
                ...peer.boardGrant,
                action: "activate",
              },
              validate,
            );
            validate();
          }
          data = { grant: peer.boardGrant, expiresAt: run.expiresAt };
        } else {
          throw new LiveChatError(
            403,
            "Whiteboard request ended or was revoked; send a new request",
          );
        }
      }
      validate();
      writeFrame(peer.socket, {
        type: "board-reply",
        id: request.id,
        ok: true,
        data,
      });
    } catch (error) {
      // Reply first: revocation rejects pending extension RPCs synchronously and
      // would otherwise replace the actionable error with "request revoked".
      try {
        writeFrame(peer.socket, {
          type: "board-reply",
          id: request.id,
          ok: false,
          error: error instanceof Error ? error.message.slice(0, 1024) : "Board request failed",
        });
      } finally {
        if ((request.action === "begin" || request.action === "grant") && peer.boardRun === run) {
          this.clearBoardAccess(peer);
        }
      }
    } finally {
      peer.boardRequests--;
    }
  }
  private async boardRequest(peer: Peer, request: BoardRequest) {
    if (++peer.boardRequests > 4) {
      peer.socket.destroy();
      return;
    }
    const validate = () => {
      if (
        !this.boards ||
        !this.peers.has(peer) ||
        peer.socket.destroyed ||
        !peer.snapshot ||
        !matchesTarget(peer.snapshot, request.target) ||
        peer.boardGrant?.grantId !== request.grantId ||
        (peer.boardRun &&
          (peer.boardRun.revoked ||
            (peer.boardRun.expiresAt !== null && peer.boardRun.expiresAt <= Date.now()))) ||
        peer.boardGrant.boardId !== request.boardId
      ) {
        throw new LiveChatError(403, "Board access is not authorized for this request");
      }
    };
    try {
      validate();
      const check = await this.validateBoardPeer(peer, request.target, validate);
      const boards = this.boards;
      if (!boards || !peer.snapshot) {
        throw new LiveChatError(403, "Board access is not authorized for this request");
      }
      await boards.ownedKey(boardSessionKey(peer.snapshot), request.boardId, check);
      const result = await boards.handle(request, check, this.boardRenderer);
      let data: typeof result | { id: string; title: string; url: string } = result;
      if (
        request.action === "create" &&
        result &&
        "id" in result &&
        typeof result.id === "string"
      ) {
        const base = process.env.FERNBLICK_PUBLIC_URL;
        const path = `/sessions/${encodeURIComponent(request.target.sessionId)}/whiteboard?boardId=${result.id}`;
        const origin = base && URL.canParse(base) ? new URL(base) : null;
        const url =
          origin &&
          ["http:", "https:"].includes(origin.protocol) &&
          !origin.username &&
          !origin.password
            ? new URL(path, origin).href
            : path;
        data = { ...result, url };
      }
      await this.validateBoardPeer(peer, request.target, check);
      check();
      writeFrame(peer.socket, {
        type: "board-reply",
        id: request.id,
        ok: true,
        data,
      });
      if ("deletedBoardId" in result && typeof result.deletedBoardId === "string") {
        this.boardDeleted(result.deletedBoardId, peer);
      } else if (request.action === "revoke") {
        this.clearBoardAccess(peer);
      }
    } catch (error) {
      writeFrame(peer.socket, {
        type: "board-reply",
        id: request.id,
        ok: false,
        error: error instanceof Error ? error.message.slice(0, 1024) : "Board operation failed",
      });
    } finally {
      peer.boardRequests--;
    }
  }
  constructor(
    readonly path: string,
    private readonly herdrSocket: string,
    private readonly inspectProcess = processIdentity,
  ) {}
  async start() {
    await privateDirectory(this.path, true);
    await removeStaleSocket(this.path);
    await new Promise<void>((done, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.path, () => {
        this.server.off("error", reject);
        done();
      });
    });
    await chmod(this.path, 0o600);
  }
  async close() {
    for (const peer of this.peers) {
      peer.socket.destroy();
    }
    await new Promise<void>((done) => {
      this.server.close(() => done());
    });
  }
  subscribe(listener: () => void, pane?: string) {
    if (this.listeners.size >= 64) {
      throw new LiveChatError(503, "Too many live chat subscribers");
    }
    this.listeners.set(listener, pane);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private notify(pane: string | undefined) {
    for (const [listener, filter] of this.listeners) {
      if (!pane || !filter || filter === pane) {
        listener();
      }
    }
  }
  private accept(socket: Socket) {
    if (this.peers.size >= 64) {
      socket.destroy();
      return;
    }
    const peer: Peer = { socket, boardRequests: 0 };
    this.peers.add(peer);
    const handshake = setTimeout(() => {
      if (!peer.snapshot) {
        socket.destroy();
      }
    }, 3000);
    handshake.unref();
    socket.on("error", () => {});
    socket.on("close", () => {
      this.clearBoardAccess(peer);
      clearTimeout(handshake);
      this.peers.delete(peer);
      for (const [id, pending] of this.pending) {
        if (pending.peer === peer) {
          clearTimeout(pending.timer);
          this.pending.delete(id);
          pending.reject(
            new LiveChatError(
              409,
              "Connection lost; outcome uncertain. Draft retained. Check Pi before trying again.",
            ),
          );
        }
      }
      this.notify(undefined);
    });
    receiveFrames(socket, (raw) => {
      const control = boardControlSchema.safeParse(raw);
      if (control.success) {
        void this.boardControl(peer, control.data);
        return;
      }
      const boardRequest = boardRequestSchema.safeParse(raw);
      if (boardRequest.success) {
        void this.boardRequest(peer, boardRequest.data);
        return;
      }
      const reply = responseSchema.safeParse(raw);
      if (reply.success) {
        const pending = this.pending.get(reply.data.id);
        if (pending?.peer === peer) {
          const response = reply.data;
          const validType =
            response.type === "ack"
              ? response.outcome === "rejected" ||
                pending.command.action === "send" ||
                pending.command.action === "stop"
              : pending.command.action === responseActions[response.type];
          const validTarget =
            response.type === "ack" ||
            (response.target.runtime === pending.command.target.runtime &&
              response.target.sessionId === pending.command.target.sessionId &&
              (response.type === "navigated" ||
                response.target.epoch === pending.command.target.epoch));
          const validModel =
            response.type !== "model-changed" ||
            (pending.command.action === "set-model" &&
              response.model.provider === pending.command.provider &&
              response.model.id === pending.command.modelId);
          const validThinking =
            response.type !== "thinking-level-changed" ||
            (pending.command.action === "set-thinking-level" &&
              response.provider === pending.command.provider &&
              response.modelId === pending.command.modelId &&
              response.level === pending.command.level);
          const validDefault =
            response.type !== "default-saved" ||
            (pending.command.action === "save-default" &&
              sameDefaultSelection(response.selection, pending.command.selection));
          if (!validType || !validTarget || !validModel || !validThinking || !validDefault) {
            socket.destroy();
            return;
          }
          if (
            response.type === "ack" &&
            response.outcome === "rejected" &&
            pending.command.action === "send" &&
            pending.command.board &&
            pending.command.board.grantId === peer.boardGrant?.grantId
          ) {
            this.clearBoardAccess(peer);
          }
          clearTimeout(pending.timer);
          this.pending.delete(response.id);
          pending.resolve(response);
        }
        return;
      }
      const parsed = snapshotSchema.safeParse(raw);
      if (!parsed.success) {
        socket.destroy();
        return;
      }
      const next = parsed.data;
      const prev = peer.snapshot;
      if (
        prev &&
        (JSON.stringify(prev.identity) !== JSON.stringify(next.identity) ||
          (prev.epoch === next.epoch && next.seq <= prev.seq))
      ) {
        socket.destroy();
        return;
      }
      if (
        prev &&
        (prev.epoch !== next.epoch ||
          (prev.capabilities?.boards && !next.capabilities?.boards) ||
          (prev.busy &&
            !next.busy &&
            !next.sendPending &&
            peer.boardRun?.expiresAt !== null &&
            peer.boardGrant?.lifetime !== "connection"))
      ) {
        this.clearBoardAccess(peer);
      }
      peer.snapshot = next;
      clearTimeout(handshake);
      this.notify(undefined);
    });
  }
  current(agent: Agent): Peer & { snapshot: Snapshot } {
    if (agent.agent !== "pi" || agent.agent_session?.kind !== "path") {
      throw new LiveChatError(
        409,
        "A saved Pi session is required for live chat",
        (!agent.agent || agent.agent === "pi") && !agent.agent_session,
      );
    }
    const connected = [...this.peers].filter(
      (p) => p.snapshot && resolve(p.snapshot.identity.herdrSocket) === resolve(this.herdrSocket),
    );
    // A pane is a location, not a durable conversation identity. Keep same-pane
    // candidates so stale session associations still fail closed below.
    const local = connected.filter((p) => p.snapshot?.identity.pane === agent.pane_id);
    const candidates = local.length
      ? local
      : connected.filter(
          (p) =>
            p.snapshot &&
            agent.agent_session?.kind === "path" &&
            resolve(p.snapshot.identity.sessionFile) === resolve(agent.agent_session.value) &&
            (!agent.pi_session_id || p.snapshot.identity.sessionId === agent.pi_session_id),
        );
    if (candidates.length !== 1) {
      throw new LiveChatError(
        409,
        candidates.length
          ? "Ambiguous Pi processes for this pane"
          : "Pi live chat extension unavailable",
        candidates.length === 0,
      );
    }
    const peer = candidates[0];
    if (!peer || !hasSnapshot(peer)) {
      throw new LiveChatError(409, "Pi live chat extension unavailable");
    }
    const snapshot = peer.snapshot;
    if (resolve(snapshot.identity.sessionFile) !== resolve(agent.agent_session.value)) {
      throw new LiveChatError(409, "Herdr and Pi session identities do not match");
    }
    if (agent.pi_session_id && snapshot.identity.sessionId !== agent.pi_session_id) {
      throw new LiveChatError(409, "Herdr and Pi session identities do not match");
    }
    return peer;
  }
  async resolve(agent: Agent): Promise<Peer & { snapshot: Snapshot }> {
    const peer = this.current(agent);
    const snapshot = peer.snapshot;
    let process;
    try {
      process = await this.inspectProcess(snapshot.identity.pid);
    } catch {
      throw new LiveChatError(409, "Pi process unavailable");
    }
    const moved = snapshot.identity.pane !== agent.pane_id;
    const hostMatches =
      !moved || (await this.processResolver?.(agent, snapshot.identity.pid)) === true;
    if (
      !hostMatches ||
      !this.peers.has(peer) ||
      this.current(agent) !== peer ||
      peer.snapshot?.epoch !== snapshot.epoch ||
      !process.alive ||
      !process.foreground ||
      process.start !== snapshot.identity.processStart ||
      process.pane !== snapshot.identity.pane ||
      !process.herdrSocket ||
      resolve(process.herdrSocket) !== resolve(this.herdrSocket)
    ) {
      throw new LiveChatError(409, "Pi process mapping is stale or not foreground");
    }
    return peer;
  }
  async command(
    agent: Agent,
    target: Target,
    action: "send" | "stop",
    text?: string,
    attachments: Array<string> = [],
  ) {
    return this.request(
      agent,
      target,
      action === "send" ? { action, text: text ?? "", attachments } : { action },
    );
  }
  async shutdownAgent(agent: Agent): Promise<void> {
    const { snapshot } = await this.resolve(agent);
    const response = await this.request(agent, targetOf(snapshot), {
      action: "shutdown",
    });
    if (response.type === "ack" && response.outcome === "rejected") {
      throw new LiveChatError(409, response.reason ?? "Pi refused to shut down");
    }
    if (response.type !== "shutdown-requested") {
      throw new LiveChatError(409, "No confirmed shutdown; inspect Pi before trying again");
    }
  }

  async request(
    agent: Agent,
    target: Target,
    input:
      | {
          action: "send";
          text: string;
          attachments: Array<string>;
          requestId?: string;
          board?: BoardGrant;
        }
      | {
          action:
            | "stop"
            | "tree"
            | "skills"
            | "compact"
            | "models"
            | "thinking-levels"
            | "shutdown";
        }
      | {
          action: "set-thinking-level";
          provider: string;
          modelId: string;
          level: ThinkingLevel;
        }
      | { action: "set-model"; provider: string; modelId: string }
      | { action: "save-default"; selection: DefaultSelection }
      | { action: "navigate"; entryId: string }
      | { action: "tree-page"; page: TreePageRequest },
  ) {
    const command = commandSchema.parse({
      ...input,
      type: "command",
      id: "requestId" in input ? (input.requestId ?? randomUUID()) : randomUUID(),
      target,
    });
    const peer = await this.resolve(agent);
    if (
      command.action === "send" &&
      "requestId" in input &&
      input.requestId &&
      peer.snapshot.version !== 2
    ) {
      throw new LiveChatError(409, "Run /reload in Pi to update the chat connection");
    }
    if (
      (command.action === "skills" ||
        (command.action === "send" && command.text.startsWith("/skill:"))) &&
      !peer.snapshot.capabilities?.skills
    ) {
      throw new LiveChatError(409, "Run /reload in Pi to enable skills in Fernblick");
    }
    if (
      (command.action === "models" || command.action === "set-model") &&
      !peer.snapshot.capabilities?.models
    ) {
      throw new LiveChatError(409, "Run /reload in Pi to enable model selection");
    }
    if (
      (command.action === "thinking-levels" || command.action === "set-thinking-level") &&
      !peer.snapshot.capabilities?.thinking
    ) {
      throw new LiveChatError(409, "Run /reload in Pi to enable thinking level selection");
    }
    if (command.action === "shutdown" && !peer.snapshot.capabilities?.shutdown) {
      throw new LiveChatError(
        409,
        "Run /reload manually in Pi to enable safe shutdown; no terminal input was sent",
      );
    }
    if (command.action === "tree-page" && !peer.snapshot.capabilities?.treePages) {
      throw new LiveChatError(409, "Run /reload in Pi to browse large conversation paths");
    }
    if (command.action === "save-default" && !peer.snapshot.capabilities?.defaults) {
      throw new LiveChatError(409, "Run /reload in Pi to enable global defaults");
    }
    if (command.action === "compact" && !peer.snapshot.capabilities?.compact) {
      throw new LiveChatError(409, "Run /reload in Pi to enable conversation compaction");
    }
    if (this.pending.has(command.id)) {
      throw new LiveChatError(409, "Command already in flight");
    }
    if (!matchesTarget(peer.snapshot, target)) {
      throw new LiveChatError(
        409,
        "Chat session changed; review the fresh snapshot before sending",
      );
    }
    if ([...this.pending.values()].some((p) => p.peer === peer)) {
      throw new LiveChatError(409, "A command is already in flight");
    }
    if (
      (command.action === "send" ||
        command.action === "shutdown" ||
        command.action === "navigate" ||
        command.action === "set-model" ||
        command.action === "set-thinking-level" ||
        command.action === "save-default" ||
        command.action === "compact") &&
      (peer.snapshot.busy || peer.snapshot.sendPending)
    ) {
      throw new LiveChatError(409, "Pi is busy or a previous send is unresolved");
    }
    if (command.action === "send" && command.board && !peer.snapshot.capabilities?.boards) {
      throw new LiveChatError(409, "Run /reload in Pi to enable whiteboard tools");
    }
    if (
      ["send", "stop", "navigate", "shutdown"].includes(command.action) ||
      (command.action === "compact" &&
        peer.boardRun?.expiresAt !== null &&
        peer.boardGrant?.lifetime !== "connection")
    ) {
      this.clearBoardAccess(peer);
    }
    if (command.action === "send" && command.board) {
      peer.boardRun = undefined; // Browser prompt pins the selected board instead of using a lazy run.
      peer.boardGrant = command.board;
    }
    const id = command.id;
    return new Promise<BridgeResponse>((done, reject) => {
      const timer = setTimeout(
        () => {
          this.pending.delete(id);
          reject(
            new LiveChatError(
              409,
              "No confirmed result; outcome uncertain. Draft retained. Check Pi before trying again.",
            ),
          );
          // Never retry a side-effecting command on this or another connection.
          peer.socket.destroy();
        },
        command.action === "compact" ? COMPACT_TIMEOUT_MS : 5000,
      );
      timer.unref();
      this.pending.set(id, { peer, command, resolve: done, reject, timer });
      if (!writeFrame(peer.socket, command)) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new LiveChatError(409, "Connection lost; outcome uncertain. Draft retained."));
      }
    });
  }
}

import type { IncomingMessage, ServerResponse } from "node:http";
import { isUint8Array } from "node:util/types";
import { z } from "zod";
import { BoardStore, BoardError } from "../boards/storage.js";
import type { LiveBridge } from "../pi/liveBridge.js";
import { boardSessionKey, LiveChatError } from "../pi/liveBridge.js";
import type { HerdrService } from "../herdr/herdrService.js";
import {
  matchesTarget,
  targetSchema,
  uploadIdSchema,
} from "../../packages/pi-live-chat/protocol.js";
import type { Target } from "../../packages/pi-live-chat/protocol.js";
import {
  boardIdSchema,
  boardTitleSchema,
  boardSceneSchema,
  MAX_BOARD_BYTES,
} from "../../packages/pi-live-chat/boardProtocol.js";
import { readImageUpload, mimeTypeForUpload } from "../uploads/imageUploads.js";
import { validatePng, validateScene } from "../boards/scene.js";
import { boardImageQualitySchema } from "../../packages/pi-live-chat/boardImageExport.js";

function sameOrigin(request: IncomingMessage) {
  const origin = request.headers.origin;
  if (!origin || new URL(origin).host !== request.headers.host) {
    throw new BoardError(403, "Cross-origin board request rejected");
  }
}
function safeRead(request: IncomingMessage) {
  if (request.headers.origin) {
    sameOrigin(request);
  }
  if (request.headers["sec-fetch-site"] === "cross-site") {
    throw new BoardError(403, "Cross-origin board request rejected");
  }
}
function json(response: ServerResponse, body: unknown) {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(JSON.stringify(body));
}
async function body(request: IncomingMessage, max: number) {
  sameOrigin(request);
  if (!request.headers["content-type"]?.startsWith("application/json")) {
    throw new BoardError(415, "Requests must use application/json");
  }
  let size = 0;
  const chunks: Array<Buffer> = [];
  for await (const raw of request) {
    const chunk: unknown = raw;
    if (!isUint8Array(chunk)) {
      throw new BoardError(400, "Invalid board request encoding");
    }
    size += chunk.byteLength;
    if (size > max) {
      throw new BoardError(413, "Board request is too large");
    }
    chunks.push(Buffer.from(chunk));
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new BoardError(400, "Invalid board JSON");
  }
}
const openSchema = z.object({
  target: targetSchema,
});
const ownedSchema = openSchema.extend({ boardId: boardIdSchema });
const saveSchema = ownedSchema.extend({
  baseRevision: z.number().int().nonnegative(),
  scene: boardSceneSchema,
});
const exportSchema = ownedSchema
  .pick({ target: true, boardId: true })
  .extend({ scene: boardSceneSchema, quality: boardImageQualitySchema })
  .strict();
const promptSchema = ownedSchema
  .extend({
    revision: z.number().int().nonnegative(),
    text: z.string().trim().min(1).max(29_000),
    uploadId: uploadIdSchema.optional(),
    requestId: z.string().uuid(),
  })
  .strict();
const sendSchema = ownedSchema.extend({
  revision: z.number().int().nonnegative(),
  uploadId: uploadIdSchema,
  mode: z.literal("image"),
  text: z.string().max(29_000),
  requestId: z.string().uuid(),
});

export function createBoardRoutes(service: HerdrService, bridge: LiveBridge, boards: BoardStore) {
  // Native terminal requests must use the same authoritative saved-session
  // association as browser routes, not just a self-reported socket snapshot.
  bridge.setBoardAgentResolver(async (pane, sessionFile) => {
    try {
      const agent = await service.getAgent(pane);
      if (agent.agent_session?.kind === "path" && agent.agent_session.value === sessionFile) {
        return agent;
      }
    } catch {
      // A cross-workspace move removes the original public pane handle.
    }
    const { agents } = await service.getDashboard();
    const matches = agents.filter(
      (agent) =>
        agent.agent === "pi" &&
        agent.agent_session?.kind === "path" &&
        agent.agent_session.value === sessionFile,
    );
    if (matches.length !== 1) {
      throw new LiveChatError(403, "Board live session host is unavailable or ambiguous");
    }
    return matches[0];
  });
  const sending = new Set<string>();
  const streams = new Set<ServerResponse>();
  async function context(pane: string, target: Target) {
    const agent = await service.getAgent(pane);
    const peer = await bridge.resolve(agent);
    const validate = () => {
      if (
        peer.socket.destroyed ||
        bridge.current(agent) !== peer ||
        !matchesTarget(peer.snapshot, target)
      ) {
        throw new LiveChatError(
          409,
          "Agent session changed. Reopen the whiteboard in the current chat.",
        );
      }
    };
    validate();
    const key = boardSessionKey(peer.snapshot);
    return { agent, peer, validate, key, id: BoardStore.idFor(key) };
  }
  return async function handleBoardRoute(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    const sent = url.pathname.match(
      /^\/api\/boards\/([a-f0-9]{64})\/snapshots\/([a-f0-9-]+)\.(png|json)$/,
    );
    if (sent && request.method === "GET") {
      safeRead(request);
      const snapshot = await boards.readSnapshot(
        boardIdSchema.parse(sent[1]),
        z.string().uuid().parse(sent[2]),
      );
      response.setHeader("Cache-Control", "private, no-store");
      if (sent[3] === "png") {
        response.setHeader("Content-Type", "image/png");
        response.end(snapshot.png);
      } else {
        response.setHeader("Content-Type", "application/json; charset=utf-8");
        response.setHeader(
          "Content-Disposition",
          `attachment; filename="whiteboard-${snapshot.revision}.flow.json"`,
        );
        response.end(
          JSON.stringify({
            format: "fernblick-flow",
            version: 1,
            scene: snapshot.scene,
          }),
        );
      }
      return true;
    }
    const route = url.pathname.match(
      /^\/api\/agents\/([^/]+)\/board(?:\/(save|send|prompt|revoke|events|export|list|create|rename|delete))?$/,
    );
    if (!route) {
      return false;
    }
    const pane = z
      .string()
      .max(128)
      .regex(/^[A-Za-z0-9:_-]+$/)
      .parse(decodeURIComponent(route[1]));
    const action = route[2];
    if (action === "events" && request.method === "GET") {
      safeRead(request);
      if (streams.size >= 64) {
        throw new BoardError(503, "Too many whiteboard streams");
      }
      const target = targetSchema.parse(Object.fromEntries(url.searchParams));
      const ctx = await context(pane, target);
      const id = url.searchParams.get("boardId");
      ctx.id = (
        await boards.open(ctx.key, ctx.validate, id === null ? undefined : boardIdSchema.parse(id))
      ).id;
      ctx.validate();
      response.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      streams.add(response);
      let closed = false;
      let reading = false;
      let dirty = true;
      let blocked = false;
      let blockedAt = 0;
      const unavailable = (error: unknown) => {
        if (closed) {
          return;
        }
        response.end(
          `data: ${JSON.stringify({ type: "unavailable", reason: error instanceof Error ? error.message : "Whiteboard disconnected" })}\n\n`,
        );
      };
      const flush = async () => {
        if (closed || reading || blocked || !dirty) {
          return;
        }
        reading = true;
        dirty = false;
        try {
          ctx.validate();
          const tabs = await boards.listTabs(ctx.key, ctx.validate);
          ctx.validate();
          if (!tabs.some((tab) => tab.id === ctx.id)) {
            response.end(
              `data: ${JSON.stringify({ type: "deleted", boardId: ctx.id, nextBoardId: tabs[0].id })}\n\n`,
            );
            return;
          }
          const state = await boards.read(ctx.id);
          ctx.validate();
          if (closed) {
            return;
          }
          blocked = !response.write(
            `data: ${JSON.stringify({ type: "changed", tabs, revision: state.revision, access: state.access, lastAuthor: state.lastAuthor, snapshots: state.snapshots.length })}\n\n`,
          );
          if (blocked) {
            blockedAt = Date.now();
          }
        } catch (error) {
          // A directory notification during read may have removed the scene.
          if (!dirty || !(error instanceof BoardError && error.status === 404)) {
            unavailable(error);
          }
        } finally {
          reading = false;
          if (dirty && !blocked && !closed) {
            void flush();
          }
        }
      };
      const notify = () => {
        dirty = true;
        void flush();
      };
      const untabs = boards.subscribeTabs(ctx.key, notify);
      const unboard = boards.subscribe(ctx.id, notify);
      const unbridge = bridge.subscribe(() => {
        try {
          ctx.validate();
        } catch (error) {
          unavailable(error);
        }
      }, pane);
      response.on("drain", () => {
        blocked = false;
        void flush();
      });
      const timer = setInterval(() => {
        if (blocked && Date.now() - blockedAt > 60_000) {
          response.destroy();
        }
        if (!blocked && !closed) {
          blocked = !response.write(": keepalive\n\n");
          if (blocked) {
            blockedAt = Date.now();
          }
        }
      }, 15_000);
      timer.unref();
      response.on("close", () => {
        closed = true;
        clearInterval(timer);
        streams.delete(response);
        untabs();
        unboard();
        unbridge();
      });
      void flush();
      return true;
    }
    if (request.method !== "POST" || action === "events") {
      return false;
    }
    const raw = await body(
      request,
      action === "save" || action === "export" ? MAX_BOARD_BYTES + 65_536 : 200_000,
    );
    const input = openSchema.parse(raw);
    const ctx = await context(pane, input.target);
    if (action === "list") {
      json(response, await boards.listTabs(ctx.key, ctx.validate));
      return true;
    }
    if (action === "create" || action === "rename") {
      const title = z
        .object({ title: action === "create" ? boardTitleSchema.optional() : boardTitleSchema })
        .parse(raw).title;
      const id = action === "rename" ? ownedSchema.parse(raw).boardId : undefined;
      json(response, await boards.changeTab(ctx.key, title, id, ctx.validate));
      return true;
    }
    if (action === "delete") {
      const { boardId } = ownedSchema.parse(raw);
      const result = await boards.deleteTab(ctx.key, boardId, ctx.validate);
      bridge.boardDeleted(boardId);
      json(response, result);
      return true;
    }
    if (!action) {
      const id = openSchema.extend({ boardId: boardIdSchema.optional() }).parse(raw).boardId;
      const state = await boards.open(ctx.key, ctx.validate, id);
      ctx.validate();
      // Only the original overview uses the legacy unqualified browser draft key.
      json(response, { ...state, original: state.id === ctx.id });
      return true;
    }
    const owned = ownedSchema.parse(raw);
    await boards.ownedKey(ctx.key, owned.boardId, ctx.validate);
    ctx.id = owned.boardId;
    if (action === "save") {
      const value = saveSchema.parse(raw);
      json(response, await boards.save(ctx.id, value.baseRevision, value.scene, ctx.validate));
    } else if (action === "export") {
      const value = exportSchema.parse(raw);
      await boards.read(ctx.id);
      ctx.validate();
      const scene = validateScene(value.scene);

      // Render a detached draft, not a save or a grant. Unsynced work can be exported too.
      const png = await bridge.exportBoardImage(scene, value.quality);
      ctx.validate();
      response.setHeader("Cache-Control", "private, no-store");
      response.setHeader("Content-Type", "image/png");
      response.setHeader(
        "Content-Disposition",
        `attachment; filename="whiteboard${value.quality === "high" ? "-high" : ""}.png"`,
      );
      response.setHeader("Content-Length", png.length);
      response.end(png);
    } else if (action === "revoke") {
      bridge.revokeBoardAccess(input.target);
      json(response, { ok: true });
    } else if (action === "prompt") {
      const value = promptSchema.parse(raw);
      if (sending.has(input.target.runtime)) {
        throw new BoardError(409, "A whiteboard send is already in flight");
      }
      if (ctx.peer.snapshot.busy || ctx.peer.snapshot.sendPending) {
        throw new BoardError(409, "Pi is busy");
      }
      if (ctx.peer.snapshot.version !== 2 || !ctx.peer.snapshot.capabilities?.boards) {
        throw new BoardError(409, "Run /reload in Pi to enable whiteboard tools");
      }
      sending.add(input.target.runtime);
      let grant: ReturnType<BoardStore["grant"]> | undefined;
      try {
        // Visual context uses the normal image pipeline, not immutable board captures.
        if (value.uploadId) {
          if (mimeTypeForUpload(value.uploadId) !== "image/png") {
            throw new BoardError(400, "Whiteboard context must be a PNG");
          }
          try {
            validatePng(await readImageUpload(value.uploadId));
          } catch {
            throw new BoardError(
              400,
              "Whiteboard image unavailable or invalid. Refresh the board and send again.",
            );
          }
          ctx.validate();
        }
        const state = await boards.read(ctx.id);
        ctx.validate();
        if (state.revision !== value.revision) {
          throw new BoardError(
            409,
            "Board changed before sending. Review it before sending again.",
          );
        }
        grant = boards.grant(ctx.id, input.target, "edit", value.revision, "request", {
          key: ctx.key,
          pinned: true,
        });
        const reply = await bridge.request(ctx.agent, input.target, {
          action: "send",
          text: value.text,
          attachments: value.uploadId ? [value.uploadId] : [],
          requestId: value.requestId,
          board: grant,
        });
        if (reply.type !== "ack" || reply.outcome !== "invoked") {
          throw new BoardError(
            409,
            reply.type === "ack"
              ? (reply.reason ?? "Pi rejected the prompt")
              : "Invalid prompt acknowledgement",
          );
        }
        json(response, reply);
      } catch (error) {
        if (grant) {
          boards.revoke(grant.grantId);
        }
        throw error;
      } finally {
        sending.delete(input.target.runtime);
      }
    } else if (action === "send") {
      const value = sendSchema.parse(raw);
      if (sending.has(input.target.runtime)) {
        throw new BoardError(409, "A whiteboard send is already in flight");
      }
      if (ctx.peer.snapshot.busy || ctx.peer.snapshot.sendPending) {
        throw new BoardError(409, "Pi is busy");
      }
      if (ctx.peer.snapshot.version !== 2) {
        throw new BoardError(409, "Run /reload in Pi to enable whiteboard sending");
      }
      if (mimeTypeForUpload(value.uploadId) !== "image/png") {
        throw new BoardError(400, "Whiteboard snapshot must be a PNG");
      }
      sending.add(input.target.runtime);
      try {
        const png = await readImageUpload(value.uploadId);
        ctx.validate();
        const sent = await boards.capture(ctx.id, value.revision, png, ctx.validate);
        ctx.validate();
        const reply = await bridge.request(ctx.agent, input.target, {
          action: "send",
          text: `${value.text.trim() || "Please look at this whiteboard."}\n\nWhiteboard snapshot (revision ${sent.revision}): /api/boards/${ctx.id}/snapshots/${sent.id}.png\nImage only: no live board access granted.`,
          attachments: [value.uploadId],
          requestId: value.requestId,
        });
        if (reply.type !== "ack" || reply.outcome !== "invoked") {
          throw new BoardError(
            409,
            reply.type === "ack"
              ? (reply.reason ?? "Pi rejected the image")
              : "Invalid image acknowledgement",
          );
        }
        json(response, reply);
      } finally {
        sending.delete(input.target.runtime);
      }
    }
    return true;
  };
}

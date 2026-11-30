import { z } from "zod";
import {
  boardIdSchema,
  boardTabSchema,
  boardTabsSchema,
  boardSceneSchema,
  boardStateSchema,
  boardTargetSchema,
} from "../../../packages/pi-live-chat/boardProtocol";
import type { BoardTarget, BoardScene } from "../../../packages/pi-live-chat/boardProtocol";
import { ackSchema, uploadIdSchema } from "../../../packages/pi-live-chat/protocol";
import { ApiError } from "../../shared/api/apiClient";
import {
  boardImageQualitySchema,
  boardImageLimits,
} from "../../../packages/pi-live-chat/boardImageExport";
import type { BoardImageQuality } from "../../../packages/pi-live-chat/boardImageExport";

const saveSchema = z.object({
  target: boardTargetSchema,
  boardId: boardIdSchema,
  baseRevision: z.number().int().nonnegative(),
  scene: boardSceneSchema,
});
const sendSchema = z.object({
  target: boardTargetSchema,
  boardId: boardIdSchema,
  revision: z.number().int().nonnegative(),
  uploadId: uploadIdSchema,
  mode: z.literal("image"),
  text: z.string().max(29_000),
  requestId: z.string().uuid(),
});
const promptSchema = sendSchema
  .omit({ uploadId: true, mode: true })
  .extend({
    text: z.string().trim().min(1).max(29_000),
    uploadId: uploadIdSchema.optional(),
  })
  .strict();
const boardEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("changed"),
    tabs: boardTabsSchema.optional(),
    revision: z.number().int().nonnegative(),
    access: boardStateSchema.shape.access,
    lastAuthor: z.string(),
    snapshots: z.number().int().min(0).max(128).optional(),
  }),
  z.object({ type: z.literal("deleted"), boardId: boardIdSchema, nextBoardId: boardIdSchema }),
  z.object({ type: z.literal("unavailable"), reason: z.string() }),
]);
export type BoardEvent = z.infer<typeof boardEventSchema>;

function endpoint(pane: string) {
  return `/api/agents/${encodeURIComponent(pane)}/board`;
}
async function post(pane: string, suffix: string, input: unknown, signal?: AbortSignal) {
  const response = await fetch(endpoint(pane) + suffix, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
      : AbortSignal.timeout(15_000),
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = z.object({ error: z.string(), code: z.string().optional() }).safeParse(body);
    throw new ApiError(
      response.status,
      response.status === 404
        ? "Whiteboard endpoint unavailable. Run /reload in Pi, then reopen the whiteboard."
        : error.success
          ? error.data.error
          : "Whiteboard request failed",
      error.success ? error.data.code : undefined,
    );
  }
  return body;
}
async function forward(
  pane: string,
  suffix: string,
  parsed: { requestId: string },
  signal?: AbortSignal,
) {
  let body: unknown;
  try {
    body = await post(pane, suffix, parsed, signal);
  } catch (error) {
    if (error instanceof ApiError) {
      throw error;
    }
    throw new Error(
      "Delivery uncertain. Check the conversation before sending again; your draft is retained.",
      { cause: error },
    );
  }
  const ack = ackSchema.safeParse(body);
  if (!ack.success || ack.data.id !== parsed.requestId) {
    throw new Error(
      "Invalid acknowledgement; delivery uncertain. Check the conversation before sending again.",
    );
  }
  if (ack.data.outcome !== "invoked") {
    throw new Error(ack.data.reason ?? "Pi rejected the request");
  }
  return ack.data;
}
export const boardApi = {
  async exportPng(
    pane: string,
    target: BoardTarget,
    boardId: string,
    scene: BoardScene,
    quality: BoardImageQuality,
    signal?: AbortSignal,
  ) {
    const input = z
      .object({
        target: boardTargetSchema,
        boardId: boardIdSchema,
        scene: boardSceneSchema,
        quality: boardImageQualitySchema,
      })
      .strict()
      .parse({ target, boardId, scene, quality });
    const response = await fetch(endpoint(pane) + "/export", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(60_000)])
        : AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      const error = z
        .object({ error: z.string() })
        .safeParse(await response.json().catch(() => null));
      throw new ApiError(
        response.status,
        error.success ? error.data.error : "Could not export PNG",
      );
    }
    if (response.headers.get("Content-Type")?.split(";")[0] !== "image/png") {
      throw new Error("Invalid PNG export response");
    }
    const blob = await response.blob();
    if (!blob.size || blob.size > boardImageLimits(quality).maxBytes) {
      throw new Error("PNG export exceeds the size limit");
    }
    return blob;
  },
  async createTab(pane: string, target: BoardTarget, signal: AbortSignal) {
    return boardTabSchema.parse(await post(pane, "/create", { target }, signal));
  },
  async deleteTab(pane: string, target: BoardTarget, boardId: string, signal: AbortSignal) {
    return z
      .object({ deletedBoardId: z.literal(boardId), nextBoardId: boardIdSchema })
      .parse(
        await post(pane, "/delete", { target, boardId: boardIdSchema.parse(boardId) }, signal),
      );
  },
  async renameTab(
    pane: string,
    target: BoardTarget,
    boardId: string,
    title: string,
    signal: AbortSignal,
  ) {
    return boardTabSchema.parse(await post(pane, "/rename", { target, boardId, title }, signal));
  },
  async open(pane: string, target: BoardTarget, signal?: AbortSignal, boardId?: string) {
    const state = boardStateSchema
      .extend({ original: z.boolean().optional() })
      .parse(await post(pane, "", { target: boardTargetSchema.parse(target), boardId }, signal));
    if (boardId && state.id !== boardId) {
      throw new Error("Server opened a different board. Reload Fernblick before editing.");
    }
    return state;
  },
  async save(pane: string, input: z.infer<typeof saveSchema>, signal?: AbortSignal) {
    return boardStateSchema.parse(await post(pane, "/save", saveSchema.parse(input), signal));
  },
  async send(pane: string, input: z.infer<typeof sendSchema>, signal?: AbortSignal) {
    return forward(pane, "/send", sendSchema.parse(input), signal);
  },
  async prompt(pane: string, input: z.infer<typeof promptSchema>, signal?: AbortSignal) {
    return forward(pane, "/prompt", promptSchema.parse(input), signal);
  },
  async revoke(pane: string, target: BoardTarget, boardId: string, signal?: AbortSignal) {
    const input = z
      .object({ target: boardTargetSchema, boardId: boardIdSchema })
      .parse({ target, boardId });
    return z.object({ ok: z.literal(true) }).parse(await post(pane, "/revoke", input, signal));
  },
  events(
    pane: string,
    target: BoardTarget,
    onEvent: (event: BoardEvent) => void,
    onDisconnect: () => void,
    boardId?: string,
  ) {
    const source = new EventSource(
      `${endpoint(pane)}/events?${new URLSearchParams(boardId ? { ...target, boardId } : target)}`,
    );
    source.onmessage = (event) => {
      try {
        const text: unknown = event.data;
        if (typeof text !== "string") {
          throw new Error("Invalid board event encoding");
        }
        onEvent(boardEventSchema.parse(JSON.parse(text)));
      } catch {
        onDisconnect();
      }
    };
    source.onerror = onDisconnect;
    return () => source.close();
  },
};

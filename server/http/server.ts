import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { z, ZodError } from "zod";
import { isUint8Array } from "node:util/types";
import {
  createAgentRequestSchema,
  markAgentReadRequestSchema,
  createTabRequestSchema,
  createWorkspaceRequestSchema,
  moveWorkspaceRequestSchema,
  workspaceFoldersRequestSchema,
  keyRequestSchema,
  paneInputRequestSchema,
  renameAgentRequestSchema,
  renameTabRequestSchema,
  resumeChatRequestSchema,
  terminalReadSourceSchema,
} from "../../src/shared/api/contracts.js";
import { HerdrRequestError } from "../herdr/HerdrClient.js";
import { pipeline } from "node:stream/promises";
import { openVideo, saveVideoUpload } from "../../packages/pi-live-chat/videos.js";
import { LocalImageError, readLocalImage } from "../images/localImages.js";
import { svgPreviewPolicy } from "../images/svgPreview.js";
import { AgentReadStatuses, ReadStatusError } from "../agents/readStatuses.js";
import type { ReadReceiptOptions } from "../agents/readStatuses.js";
import {
  mimeTypeForUpload,
  readImageUpload,
  saveImageUpload,
  uploadIdPattern,
} from "../uploads/imageUploads.js";
import type { HerdrService } from "../herdr/herdrService.js";
import type { LiveBridge } from "../pi/liveBridge.js";
import { LiveChatError } from "../pi/liveBridge.js";
import { SavedChatError } from "../pi/sessionCatalog.js";
import { liveEvents } from "../pi/liveEvents.js";
import type { BoardStore } from "../boards/storage.js";
import { BoardError } from "../boards/storage.js";
import { createBoardRoutes } from "./boardRoutes.js";
import { HttpError } from "./HttpError.js";
import { agentFileRequestSchema } from "../../src/shared/api/agentFiles.js";
import { readAgentPath } from "./agentFiles.js";
import { listWorkspaceFolders } from "./workspaceFolders.js";
import {
  matchesTarget,
  targetSchema as chatTargetSchema,
  sendInputSchema,
  modelSelectionSchema,
  thinkingSelectionSchema,
  defaultSelectionSchema,
  MAX_IMAGE_BYTES,
  MAX_VIDEO_BYTES,
  videoIdPattern,
  videoTypes,
} from "../../packages/pi-live-chat/protocol.js";
import { treePageRequestSchema } from "../../packages/pi-live-chat/treeProtocol.js";
import {
  createReadReceiptDiagnostics,
  READ_RECEIPT_REQUEST_ID_HEADER,
  safeReadReceiptRequestId,
} from "../../src/shared/api/readReceiptDiagnostics.js";

const chatCommandSchema = sendInputSchema.safeExtend({
  target: chatTargetSchema,
  requestId: z.string().uuid().optional(),
});
const treeRequestSchema = z.object({
  target: chatTargetSchema,
  entryId: z.string().min(1).max(256).optional(),
});

const MAX_BODY_BYTES = 40_000;
const targetSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9:_-]+$/);
const linesSchema = z.coerce.number().int().min(20).max(2000).default(400);

const contentTypes = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".webmanifest", "application/manifest+json; charset=utf-8"],
  [".png", "image/png"],
  [".txt", "text/plain; charset=utf-8"],
  [".woff2", "font/woff2"],
  [".woff", "font/woff"],
  [".ttf", "font/ttf"],
  [".svg", "image/svg+xml"],
]);

function setSecurityHeaders(response: ServerResponse) {
  response.setHeader(
    "Content-Security-Policy",
    // React Flow positions its canvas nodes with inline styles.
    // Markdown images may load directly from web/tailnet URLs. Scripts and API
    // connections remain same-origin; no server-side image proxy is exposed.
    "default-src 'self'; connect-src 'self'; media-src 'self' blob:; img-src 'self' blob: data: http: https:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; worker-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  );
  response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  response.setHeader("Permissions-Policy", "camera=(), geolocation=(), microphone=()");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
}

interface HttpErrorBody {
  error: string;
  code?: string;
}
function sendJson(response: ServerResponse, status: number, body: unknown) {
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(JSON.stringify(body));
}

function requestBytes(chunk: unknown): Buffer<ArrayBufferLike> {
  if (typeof chunk === "string" || isUint8Array(chunk)) {
    return Buffer.from(chunk);
  }
  throw new HttpError(400, "Invalid request bytes");
}
async function readJson(request: IncomingMessage) {
  if (!request.headers["content-type"]?.startsWith("application/json")) {
    throw new HttpError(415, "Requests must use application/json");
  }

  const chunks: Array<Buffer> = [];
  let size = 0;

  for await (const chunk of request) {
    const buffer = requestBytes(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, "Request is too large");
    }
    chunks.push(buffer);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "Request body is not valid JSON");
  }
}

async function readBytes(request: IncomingMessage, limit: number) {
  const chunks: Array<Buffer> = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = requestBytes(chunk);
    size += buffer.length;
    if (size > limit) {
      throw new HttpError(413, "Attachment is too large");
    }
    chunks.push(buffer);
  }
  if (!size) {
    throw new HttpError(400, "Attachment is empty");
  }
  return Buffer.concat(chunks);
}

async function serveVideo(id: string, request: IncomingMessage, response: ServerResponse) {
  const { file, size, mime } = await openVideo(id);
  try {
    let start = 0;
    let end = size - 1;
    response.setHeader("Accept-Ranges", "bytes");
    const range = request.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (match) {
        start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
        if (match[1] && match[2]) {
          end = Math.min(end, Number(match[2]));
        }
      }
      if (!match || start > end) {
        response.writeHead(416, { "Content-Range": `bytes */${size}` });
        response.end();
        return;
      }
      response.statusCode = 206;
      response.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
    }
    response.setHeader("Content-Type", mime);
    response.setHeader("Content-Length", end - start + 1);
    // Browsers routinely cancel a range request when seeking.
    await pipeline(file.createReadStream({ start, end }), response).catch(() => response.destroy());
  } finally {
    await file.close();
  }
}

function requireSameOrigin(request: IncomingMessage) {
  const origin = request.headers.origin;
  const host = request.headers.host;
  if (!origin || !host) {
    throw new HttpError(403, "Missing request origin");
  }

  const originUrl = new URL(origin);
  if (originUrl.host !== host) {
    throw new HttpError(403, "Cross-origin request rejected");
  }
}

function getAgentRoute(pathname: string) {
  const match = pathname.match(
    /^\/api\/agents\/([^/]+)(?:\/(output|chat|files|prompt|stop|tree|tree-page|tree-navigation|skills|compact|models|set-model|thinking-levels|set-thinking-level|save-default|keys|restart|exit|read))?$/,
  );
  if (!match) {
    return null;
  }

  const target = targetSchema.safeParse(decodeURIComponent(match[1]));
  if (!target.success) {
    throw new HttpError(400, "Invalid agent target");
  }

  return { target: target.data, action: match[2] };
}

function getPaneRoute(pathname: string) {
  const match = pathname.match(/^\/api\/panes\/([^/]+)(?:\/(output|input|keys))?$/);
  if (!match) {
    return null;
  }
  const paneId = targetSchema.safeParse(decodeURIComponent(match[1]));
  if (!paneId.success) {
    throw new HttpError(400, "Invalid pane target");
  }
  return { paneId: paneId.data, action: match[2] };
}

function getTabTarget(pathname: string) {
  const match = pathname.match(/^\/api\/tabs\/([^/]+)$/);
  if (!match) {
    return null;
  }
  const tabId = targetSchema.safeParse(decodeURIComponent(match[1]));
  if (!tabId.success) {
    throw new HttpError(400, "Invalid tab target");
  }
  return tabId.data;
}

async function handleApi(
  request: IncomingMessage,
  response: ServerResponse,
  service: HerdrService,
  bridge: LiveBridge,
  readStatuses?: AgentReadStatuses,
  logReadReceipt = createReadReceiptDiagnostics(),
) {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);

  if (request.method === "GET" && url.pathname === "/api/local-images") {
    response.setHeader("Cache-Control", "private, no-store");
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    if (request.headers.origin) {
      requireSameOrigin(request);
    }
    const site = request.headers["sec-fetch-site"];
    if (site && site !== "same-origin" && site !== "none") {
      throw new HttpError(403, "Cross-origin request rejected");
    }
    const { bytes, mimeType } = await readLocalImage(
      url.searchParams.get("path") ?? "",
      url.searchParams.get("match") === "stem",
    );
    if (mimeType === "image/svg+xml") {
      response.setHeader("Content-Security-Policy", svgPreviewPolicy);
      response.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
    } else {
      response.setHeader("Content-Type", mimeType);
    }
    response.setHeader("Content-Length", bytes.length);
    response.end(bytes);
    return true;
  }

  const uploadMatch = url.pathname.match(/^\/api\/uploads\/([^/]+)$/);
  if (request.method === "GET" && uploadMatch) {
    const id = decodeURIComponent(uploadMatch[1]);
    response.setHeader("Cache-Control", "private, no-store");
    if (videoIdPattern.test(id)) {
      try {
        await serveVideo(id, request, response);
      } catch {
        throw new HttpError(404, "Video no longer available");
      }
      return true;
    }
    if (!uploadIdPattern.test(id)) {
      throw new HttpError(400, "Invalid image attachment");
    }
    response.statusCode = 200;
    response.setHeader("Content-Type", mimeTypeForUpload(id));
    try {
      response.end(await readImageUpload(id));
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        throw new HttpError(404, "Image no longer available");
      }
      throw error;
    }
    return true;
  }

  const videoUpload = url.pathname === "/api/uploads/videos";
  if (request.method === "POST" && (videoUpload || url.pathname === "/api/uploads/images")) {
    requireSameOrigin(request);
    const mimeType = request.headers["content-type"]?.split(";", 1)[0];
    if (videoUpload && (!mimeType || !Object.hasOwn(videoTypes, mimeType))) {
      throw new HttpError(415, "A supported video is required");
    }
    if (!mimeType || (!videoUpload && !mimeType.startsWith("image/"))) {
      throw new HttpError(415, "A supported image is required");
    }
    try {
      sendJson(
        response,
        201,
        videoUpload
          ? await saveVideoUpload(await readBytes(request, MAX_VIDEO_BYTES), mimeType)
          : await saveImageUpload(await readBytes(request, MAX_IMAGE_BYTES), mimeType),
      );
    } catch (error) {
      if (error instanceof HttpError) {
        throw error;
      }
      throw new HttpError(400, error instanceof Error ? error.message : "Invalid image");
    }
    return true;
  }

  if (request.method === "GET" && url.pathname === "/api/chats") {
    if (request.headers.origin) {
      requireSameOrigin(request);
    }
    if (request.headers["sec-fetch-site"] === "cross-site") {
      throw new HttpError(403, "Cross-origin request rejected");
    }
    response.setHeader("Cache-Control", "no-store");
    sendJson(response, 200, await service.getSavedChats());
    return true;
  }

  const sessionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)$/);
  if (request.method === "GET" && sessionMatch) {
    if (request.headers.origin) {
      requireSameOrigin(request);
    }
    if (request.headers["sec-fetch-site"] === "cross-site") {
      throw new HttpError(403, "Cross-origin request rejected");
    }
    const sessionId = z
      .string()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9_-]+$/)
      .parse(decodeURIComponent(sessionMatch[1]));
    response.setHeader("Cache-Control", "no-store");
    sendJson(response, 200, await service.getSession(sessionId));
    return true;
  }

  const deleteChatMatch = url.pathname.match(/^\/api\/chats\/([a-f0-9]{64})$/);
  if (request.method === "DELETE" && deleteChatMatch) {
    requireSameOrigin(request);
    const deleted = await service.deleteChat(deleteChatMatch[1]);
    sendJson(response, 200, { ok: true, ...deleted });
    return true;
  }

  const resumeMatch = url.pathname.match(/^\/api\/chats\/([a-f0-9]{64})\/resume$/);
  if (request.method === "POST" && resumeMatch) {
    requireSameOrigin(request);
    const body = resumeChatRequestSchema.parse(await readJson(request));
    sendJson(response, 200, {
      agent: await service.resumeChat(resumeMatch[1], body.workspaceId),
    });
    return true;
  }

  if (request.method === "GET" && url.pathname === "/api/agents") {
    response.setHeader("Cache-Control", "no-store");
    sendJson(response, 200, await (readStatuses ?? service).getDashboard());
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/agents") {
    requireSameOrigin(request);
    const body = createAgentRequestSchema.parse(await readJson(request));
    const agent = await service.createPiAgent(body.workspaceId, body.name, body.tabLabel);
    sendJson(response, 201, { agent });
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/workspaces/folders") {
    response.setHeader("Cache-Control", "private, no-store");
    requireSameOrigin(request);
    const { path } = workspaceFoldersRequestSchema.parse(await readJson(request));
    sendJson(response, 200, await listWorkspaceFolders(path));
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/workspaces") {
    requireSameOrigin(request);
    const body = createWorkspaceRequestSchema.parse(await readJson(request));
    const workspace = await service.createWorkspace(body.label, body.cwd);
    sendJson(response, 201, { workspace });
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/workspaces/move") {
    requireSameOrigin(request);
    const body = moveWorkspaceRequestSchema.parse(await readJson(request));
    await service.moveWorkspace(body.workspaceId, body.beforeWorkspaceId);
    sendJson(response, 200, { ok: true });
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/tabs") {
    requireSameOrigin(request);
    const body = createTabRequestSchema.parse(await readJson(request));
    const tab = await service.createTab(body.workspaceId, body.label);
    sendJson(response, 201, { tab });
    return true;
  }

  const tabTarget = getTabTarget(url.pathname);
  if (request.method === "PATCH" && tabTarget) {
    requireSameOrigin(request);
    const body = renameTabRequestSchema.parse(await readJson(request));
    await service.renameTab(tabTarget, body.label);
    sendJson(response, 200, { ok: true });
    return true;
  }
  if (request.method === "DELETE" && tabTarget) {
    requireSameOrigin(request);
    await service.closeTab(tabTarget);
    sendJson(response, 200, { ok: true });
    return true;
  }

  const paneRoute = getPaneRoute(url.pathname);
  if (paneRoute && request.method === "DELETE" && !paneRoute.action) {
    requireSameOrigin(request);
    await service.closePane(paneRoute.paneId);
    sendJson(response, 200, { ok: true });
    return true;
  }
  if (paneRoute && request.method === "GET" && paneRoute.action === "output") {
    const lines = linesSchema.parse(url.searchParams.get("lines") ?? undefined);
    const source = terminalReadSourceSchema.parse(url.searchParams.get("source") ?? "visible");
    sendJson(response, 200, await service.readPane(paneRoute.paneId, lines, source));
    return true;
  }
  if (paneRoute && request.method === "POST" && paneRoute.action === "input") {
    requireSameOrigin(request);
    const body = paneInputRequestSchema.parse(await readJson(request));
    await service.sendPaneInput(paneRoute.paneId, body.text);
    sendJson(response, 200, { ok: true });
    return true;
  }
  if (paneRoute && request.method === "POST" && paneRoute.action === "keys") {
    requireSameOrigin(request);
    const body = keyRequestSchema.parse(await readJson(request));
    await service.sendPaneKey(paneRoute.paneId, body.key);
    sendJson(response, 200, { ok: true });
    return true;
  }

  const route = getAgentRoute(url.pathname);
  if (!route) {
    return false;
  }

  if (request.method === "POST" && route.action === "files") {
    response.setHeader("Cache-Control", "private, no-store");
    requireSameOrigin(request);
    const { target, expectedCwd, path } = agentFileRequestSchema.parse(await readJson(request));
    const agent = await service.getAgent(route.target);
    const peer = await bridge.resolve(agent);
    const validate = () => {
      if (
        peer.socket.destroyed ||
        bridge.current(agent) !== peer ||
        !matchesTarget(peer.snapshot, target) ||
        peer.snapshot.status.cwd !== expectedCwd
      ) {
        throw new HttpError(409, "The agent or working directory changed. Reopen Files.");
      }
    };
    validate();
    const result = await readAgentPath(peer.snapshot.status.cwd, path);
    validate();
    sendJson(response, 200, result);
    return true;
  }

  if (request.method === "POST" && route.action === "read") {
    const requestId =
      safeReadReceiptRequestId(request.headers[READ_RECEIPT_REQUEST_ID_HEADER.toLowerCase()]) ??
      randomUUID();
    const started = performance.now();
    response.setHeader(READ_RECEIPT_REQUEST_ID_HEADER, requestId);
    let category: Parameters<typeof logReadReceipt>[0]["category"] = "success";
    const logResult = (aborted: boolean) => {
      logReadReceipt({
        boundary: "request",
        operation: "save",
        requestId,
        category: aborted ? "aborted" : category,
        status: aborted ? undefined : response.statusCode,
        durationMs: performance.now() - started,
      });
    };
    response.once("finish", () => logResult(false));
    response.once("close", () => {
      if (!response.writableFinished) {
        logResult(true);
      }
    });
    try {
      requireSameOrigin(request);
      const body = markAgentReadRequestSchema.parse(await readJson(request));
      if (!readStatuses) {
        throw new HttpError(503, "Read receipt storage is not configured");
      }
      await readStatuses.markRead(route.target, body.completionId, requestId);
      sendJson(response, 200, { ok: true });
      return true;
    } catch (error) {
      category =
        error instanceof ReadStatusError && (error.status === 404 || error.status === 409)
          ? "stale"
          : error instanceof ZodError
            ? "request_validation"
            : error instanceof HerdrRequestError || error instanceof ReadStatusError
              ? "dependency"
              : error instanceof HttpError
                ? "http"
                : "unexpected";
      throw error;
    }
  }

  if (request.method === "PATCH" && !route.action) {
    requireSameOrigin(request);
    const body = renameAgentRequestSchema.parse(await readJson(request));
    await service.renameAgent(route.target, body.name);
    sendJson(response, 200, { ok: true });
    return true;
  }

  if (request.method === "GET" && route.action === "chat") {
    if (request.headers.origin) {
      requireSameOrigin(request);
    }
    if (request.headers["sec-fetch-site"] === "cross-site") {
      throw new HttpError(403, "Cross-origin request rejected");
    }
    liveEvents(response, await service.getAgent(route.target), bridge);
    return true;
  }

  if (request.method === "GET" && route.action === "output") {
    const lines = linesSchema.parse(url.searchParams.get("lines") ?? undefined);
    const source = terminalReadSourceSchema.parse(url.searchParams.get("source") ?? "visible");
    sendJson(response, 200, await service.readAgent(route.target, lines, source));
    return true;
  }

  if (request.method === "POST" && route.action === "exit") {
    requireSameOrigin(request);
    await service.exitPiAgent(route.target, (agent) => bridge.shutdownAgent(agent));
    sendJson(response, 200, { ok: true });
    return true;
  }

  if (request.method === "POST" && route.action === "restart") {
    requireSameOrigin(request);
    sendJson(response, 200, {
      agent: await service.restartPiAgent(route.target, (agent) => bridge.shutdownAgent(agent)),
    });
    return true;
  }

  if (
    request.method === "POST" &&
    [
      "prompt",
      "stop",
      "tree",
      "tree-page",
      "tree-navigation",
      "skills",
      "compact",
      "models",
      "set-model",
      "thinking-levels",
      "set-thinking-level",
      "save-default",
    ].includes(route.action)
  ) {
    requireSameOrigin(request);
    const raw = await readJson(request);
    let input: Parameters<LiveBridge["request"]>[2];
    let target: z.infer<typeof chatTargetSchema>;
    if (route.action === "prompt") {
      const body = chatCommandSchema.parse(raw);
      target = body.target;
      input = {
        action: "send",
        text: body.text,
        attachments: body.attachments,
        requestId: body.requestId,
      };
    } else if (route.action === "tree-page") {
      const body = z.object({ target: chatTargetSchema, page: treePageRequestSchema }).parse(raw);
      target = body.target;
      input = { action: "tree-page", page: body.page };
    } else if (route.action === "save-default") {
      const body = z
        .object({ target: chatTargetSchema, selection: defaultSelectionSchema })
        .parse(raw);
      target = body.target;
      input = { action: "save-default", selection: body.selection };
    } else if (route.action === "set-thinking-level") {
      const body = thinkingSelectionSchema.extend({ target: chatTargetSchema }).parse(raw);
      target = body.target;
      input = {
        action: "set-thinking-level",
        provider: body.provider,
        modelId: body.modelId,
        level: body.level,
      };
    } else if (route.action === "set-model") {
      const body = modelSelectionSchema.extend({ target: chatTargetSchema }).parse(raw);
      target = body.target;
      input = {
        action: "set-model",
        provider: body.provider,
        modelId: body.modelId,
      };
    } else {
      const body = treeRequestSchema.parse(raw);
      target = body.target;
      if (route.action === "tree-navigation") {
        if (!body.entryId) {
          throw new HttpError(400, "Entry ID required");
        }
        input = { action: "navigate", entryId: body.entryId };
      } else {
        input = {
          action: z
            .enum(["tree", "stop", "skills", "compact", "models", "thinking-levels"])
            .parse(route.action),
        };
      }
    }
    const reply = await bridge.request(await service.getAgent(route.target), target, input);
    if (reply.type === "ack" && reply.outcome === "rejected") {
      sendJson(response, 409, { error: reply.reason });
    } else {
      sendJson(response, 200, reply);
    }
    return true;
  }

  if (request.method === "POST" && route.action === "keys") {
    requireSameOrigin(request);
    const body = keyRequestSchema.parse(await readJson(request));
    await service.sendKey(route.target, body.key);
    sendJson(response, 200, { ok: true });
    return true;
  }

  return false;
}

function serveStatic(request: IncomingMessage, response: ServerResponse, publicDir: string) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return false;
  }

  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  const requestedPath = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  let filePath = resolve(publicDir, requestedPath);
  if (!filePath.startsWith(`${resolve(publicDir)}${sep}`)) {
    return false;
  }

  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    filePath = resolve(publicDir, "index.html");
  }
  if (!existsSync(filePath)) {
    return false;
  }

  response.statusCode = 200;
  // Revalidate the shell and worker so an installed app can discover releases.
  response.setHeader("Cache-Control", "no-cache");
  response.setHeader(
    "Content-Type",
    contentTypes.get(extname(filePath)) ?? "application/octet-stream",
  );
  if (request.method === "HEAD") {
    response.end();
  } else {
    createReadStream(filePath).pipe(response);
  }
  return true;
}

export function createHttpServer(
  service: HerdrService,
  publicDir: string,
  bridge: LiveBridge,
  boards?: BoardStore,
  readReceiptOptions?: ReadReceiptOptions,
) {
  const logReadReceipt = createReadReceiptDiagnostics(readReceiptOptions?.diagnostics);
  const readStatuses = readReceiptOptions
    ? new AgentReadStatuses(service, readReceiptOptions)
    : undefined;
  if (boards) {
    bridge.setBoardStore(boards);
  }
  bridge.setProcessResolver?.((agent, pid) => service.hasForegroundProcess(agent, pid));
  const handleBoard = boards ? createBoardRoutes(service, bridge, boards) : undefined;
  return createServer((request, response) => {
    void (async () => {
      setSecurityHeaders(response);

      try {
        const handled = request.url?.startsWith("/api/")
          ? (await handleBoard?.(request, response)) ||
            (await handleApi(request, response, service, bridge, readStatuses, logReadReceipt))
          : serveStatic(request, response, publicDir);

        if (!handled) {
          sendJson(response, 404, { error: "Not found" });
        }
      } catch (error) {
        if (error instanceof ZodError) {
          sendJson(response, 400, { error: "Invalid request" });
          return;
        }
        if (
          error instanceof HttpError ||
          error instanceof LocalImageError ||
          error instanceof LiveChatError ||
          error instanceof BoardError ||
          error instanceof SavedChatError ||
          error instanceof ReadStatusError
        ) {
          const body: HttpErrorBody = { error: error.message };
          if (error instanceof BoardError && error.code) {
            body.code = error.code;
          }
          sendJson(response, error.status, body);
          return;
        }
        if (error instanceof HerdrRequestError) {
          const status =
            error.code === "unavailable" ? 503 : error.code === "agent_busy" ? 409 : 502;
          sendJson(response, status, {
            error: error.message,
            code: error.code,
          });
          return;
        }

        sendJson(response, 500, { error: "Unexpected server error" });
      }
    })();
  });
}

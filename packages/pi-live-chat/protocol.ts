import { z } from "zod";
import { boardGrantSchema } from "./boardProtocol.js";
import { treePageRequestSchema, treePageSchema } from "./treeProtocol.js";

export const MAX_FRAME = 4 * 1024 * 1024;
export const MAX_TEXT = 32_000;
export const COMPACT_TIMEOUT_MS = 120_000;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS = 10;
export const uploadIdPattern =
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(?:png|jpg|gif|webp)$/;
export const uploadIdSchema = z.string().regex(uploadIdPattern);
export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
export const videoTypes = {
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
} as const;
export const videoIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(?:mp4|webm|mov)$/;
export const attachmentIdSchema = z.union([uploadIdSchema, z.string().regex(videoIdPattern)]);
export const sendInputSchema = z
  .object({
    text: z.string().trim().max(MAX_TEXT),
    attachments: z.array(attachmentIdSchema).max(MAX_ATTACHMENTS).default([]),
  })
  .refine(
    (value) => value.text.length > 0 || value.attachments.length > 0,
    "Message or attachment required",
  );
export const MAX_MESSAGES = 512;
export const MAX_SNAPSHOT = 2 * 1024 * 1024;
const id = z.string().min(1).max(256);
export const footerRequestEvent = "pi.status-footer.request.v1";
export const footerUpdateEvent = "pi.status-footer.update.v1";
const footerLinesSchema = z.array(z.string().max(8192)).min(1).max(2);
export const footerPublicationSchema = z.object({
  version: z.literal(1),
  sessionId: id,
  sessionFile: z.string().startsWith("/").max(4096),
  lines: footerLinesSchema.nullable(),
});
const identitySchema = z.object({
  runtime: z.string().uuid(),
  pid: z.number().int().positive(),
  processStart: id,
  pane: id,
  herdrSocket: z.string().startsWith("/").max(4096),
  sessionId: id,
  sessionFile: z.string().startsWith("/").max(4096),
});
export const messageSchema = z.object({
  id,
  role: z.enum(["user", "assistant", "thinking", "tool", "status"]),
  text: z.string().max(MAX_TEXT + 32),
  toolName: z.string().max(256).optional(),
  isError: z.boolean().optional(),
  timestamp: z.number().finite().optional(),
  attachments: z
    .array(
      z
        .string()
        .max(180_000)
        .regex(
          /^(?:data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]*={0,2}|\/api\/uploads\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(?:png|jpg|gif|webp|mp4|mov|webm))$/,
        ),
    )
    .max(MAX_ATTACHMENTS)
    .optional(),
});
const thinkingLevelSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
export type ThinkingLevel = z.infer<typeof thinkingLevelSchema>;
export const snapshotSchema = z.object({
  type: z.literal("snapshot"),
  version: z.union([z.literal(1), z.literal(2)]),
  capabilities: z
    .object({
      boards: z.literal(true).optional(),
      skills: z.literal(true).optional(),
      compact: z.literal(true).optional(),
      models: z.literal(true).optional(),
      thinking: z.literal(true).optional(),
      defaults: z.literal(true).optional(),
      treePages: z.literal(true).optional(),
      shutdown: z.literal(true).optional(),
    })
    .optional(),
  identity: identitySchema,
  epoch: z.string().uuid(),
  seq: z.number().int().nonnegative(),
  busy: z.boolean(),
  compacting: z.boolean().optional(),
  sendPending: z.boolean(),
  truncated: z.boolean(),
  messages: z.array(messageSchema).max(MAX_MESSAGES),
  status: z.object({
    footerLines: footerLinesSchema.optional(),
    cwd: z.string().max(4096),
    model: z.string().max(256).optional(),
    provider: z.string().max(256).optional(),
    thinkingLevel: thinkingLevelSchema.optional(),
    totalTokens: z.number().finite(),
    cost: z.number().finite(),
  }),
});
export const targetSchema = z.object({
  runtime: z.string().uuid(),
  epoch: z.string().uuid(),
  sessionId: id,
});
export type PiTreeNode = {
  id: string;
  parentId: string | null;
  role: "user" | "assistant";
  text: string;
  timestamp?: string;
  label?: string;
  isActivePath: boolean;
  children: Array<PiTreeNode>;
};
const piTreeNodeSchema: z.ZodType<PiTreeNode> = z.lazy(() =>
  z.object({
    id,
    parentId: id.nullable(),
    role: z.enum(["user", "assistant"]),
    text: z.string().max(MAX_TEXT),
    timestamp: z.string().max(64).optional(),
    label: z.string().max(256).optional(),
    isActivePath: z.boolean(),
    children: z.array(piTreeNodeSchema).max(2000),
  }),
);
const piTreeSchema = z.object({
  roots: z.array(piTreeNodeSchema).max(2000),
  leafId: id.nullable(),
});
export type PiTree = z.infer<typeof piTreeSchema>;
export const MAX_SKILLS = 1000;
export const skillSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[^\s]+$/),
  description: z.string().max(2048),
  path: z.string().max(4096),
  scope: z.enum(["user", "project", "temporary"]),
});
export type AgentSkill = z.infer<typeof skillSchema>;
export const skillsResponseSchema = z.object({
  type: z.literal("skills"),
  id: z.string().uuid(),
  target: targetSchema,
  skills: z.array(skillSchema).max(MAX_SKILLS),
  truncated: z.boolean(),
});
export const agentModelSchema = z.object({
  id,
  provider: id,
  name: z.string().min(1).max(256),
});
export type AgentModel = z.infer<typeof agentModelSchema>;
export const modelSelectionSchema = z.object({ provider: id, modelId: id });
export const globalDefaultsSchema = z.object({
  model: modelSelectionSchema.nullable(),
  thinkingLevel: thinkingLevelSchema.nullable(),
});
// Optional for older bridges. Present defaults also advertise row-level saving.
const defaultInfoShape = {
  defaults: globalDefaultsSchema.optional(),
  defaultsError: z.string().max(512).optional(),
};
export const modelsResponseSchema = z.object({
  ...defaultInfoShape,
  type: z.literal("models"),
  id: z.string().uuid(),
  target: targetSchema,
  models: z.array(agentModelSchema).max(1000),
  truncated: z.boolean(),
});
export const modelChangedResponseSchema = z.object({
  type: z.literal("model-changed"),
  id: z.string().uuid(),
  target: targetSchema,
  model: agentModelSchema,
});
export const thinkingSelectionSchema = modelSelectionSchema.extend({ level: thinkingLevelSchema });
export const thinkingStateSchema = thinkingSelectionSchema.extend({
  levels: z.array(thinkingLevelSchema).min(1).max(7),
});
export const thinkingLevelsResponseSchema = thinkingStateSchema.extend({
  ...defaultInfoShape,
  type: z.literal("thinking-levels"),
  id: z.string().uuid(),
  target: targetSchema,
});
export const thinkingChangedResponseSchema = thinkingSelectionSchema.extend({
  type: z.literal("thinking-level-changed"),
  id: z.string().uuid(),
  target: targetSchema,
});
export const defaultSelectionSchema = z.discriminatedUnion("kind", [
  modelSelectionSchema.extend({ kind: z.literal("model") }),
  thinkingSelectionSchema.extend({ kind: z.literal("thinking") }),
]);
export type DefaultSelection = z.infer<typeof defaultSelectionSchema>;
export const defaultSavedResponseSchema = z.object({
  type: z.literal("default-saved"),
  id: z.string().uuid(),
  target: targetSchema,
  selection: defaultSelectionSchema,
});
export function sameDefaultSelection(a: DefaultSelection, b: DefaultSelection) {
  return (
    a.kind === b.kind &&
    a.provider === b.provider &&
    a.modelId === b.modelId &&
    (a.kind !== "thinking" || (b.kind === "thinking" && a.level === b.level))
  );
}
export const commandSchema = z
  .discriminatedUnion("action", [
    z.object({
      type: z.literal("command"),
      id: z.string().uuid(),
      target: targetSchema,
      action: z.literal("save-default"),
      selection: defaultSelectionSchema,
    }),
    z.object({
      type: z.literal("command"),
      id: z.string().uuid(),
      target: targetSchema,
      action: z.enum(["tree", "skills", "compact", "models", "thinking-levels", "shutdown"]),
    }),
    z.object({
      type: z.literal("command"),
      id: z.string().uuid(),
      target: targetSchema,
      action: z.literal("tree-page"),
      page: treePageRequestSchema,
    }),
    thinkingSelectionSchema.extend({
      type: z.literal("command"),
      id: z.string().uuid(),
      target: targetSchema,
      action: z.literal("set-thinking-level"),
    }),
    modelSelectionSchema.extend({
      type: z.literal("command"),
      id: z.string().uuid(),
      target: targetSchema,
      action: z.literal("set-model"),
    }),
    z.object({
      type: z.literal("command"),
      id: z.string().uuid(),
      target: targetSchema,
      action: z.literal("navigate"),
      entryId: id,
    }),
    z.object({
      type: z.literal("command"),
      id: z.string().uuid(),
      target: targetSchema,
      action: z.literal("send"),
      text: z.string().trim().max(MAX_TEXT),
      attachments: z.array(attachmentIdSchema).max(MAX_ATTACHMENTS).default([]),
      board: boardGrantSchema.optional(),
    }),
    z.object({
      type: z.literal("command"),
      id: z.string().uuid(),
      target: targetSchema,
      action: z.literal("stop"),
    }),
  ])
  .refine(
    (command) =>
      command.action !== "send" || command.text.length > 0 || command.attachments.length > 0,
    "Message or attachment required",
  );
export const ackSchema = z.object({
  type: z.literal("ack"),
  id: z.string().uuid(),
  outcome: z.enum(["invoked", "rejected"]),
  reason: z.string().max(512).optional(),
});
export const treeResponseSchema = z.object({
  type: z.literal("tree"),
  id: z.string().uuid(),
  target: targetSchema,
  tree: piTreeSchema,
});
export const treePageResponseSchema = z.object({
  type: z.literal("tree-page"),
  id: z.string().uuid(),
  target: targetSchema,
  page: treePageSchema,
});
export const navigationResponseSchema = z.object({
  type: z.literal("navigated"),
  id: z.string().uuid(),
  target: targetSchema,
  prompt: z
    .object({
      text: z.string().max(MAX_TEXT),
      attachments: z.array(attachmentIdSchema).max(MAX_ATTACHMENTS),
    })
    .optional(),
});
export const compactionResponseSchema = z.object({
  type: z.literal("compacted"),
  id: z.string().uuid(),
  target: targetSchema,
});
const shutdownResponseSchema = z.object({
  type: z.literal("shutdown-requested"),
  id: z.string().uuid(),
  target: targetSchema,
});
export const responseSchema = z.union([
  ackSchema,
  shutdownResponseSchema,
  treeResponseSchema,
  treePageResponseSchema,
  navigationResponseSchema,
  skillsResponseSchema,
  compactionResponseSchema,
  modelsResponseSchema,
  modelChangedResponseSchema,
  thinkingLevelsResponseSchema,
  thinkingChangedResponseSchema,
  defaultSavedResponseSchema,
]);
export type BridgeResponse = z.infer<typeof responseSchema>;
export type Identity = z.infer<typeof identitySchema>;
export type Snapshot = z.infer<typeof snapshotSchema>;
export type ChatMessage = z.infer<typeof messageSchema>;
export type Command = z.infer<typeof commandSchema>;
export type Target = z.infer<typeof targetSchema>;
export function targetOf(s: Snapshot): Target {
  return { runtime: s.identity.runtime, epoch: s.epoch, sessionId: s.identity.sessionId };
}
export function sameTarget(a: Target, b: Target) {
  return a.runtime === b.runtime && a.epoch === b.epoch && a.sessionId === b.sessionId;
}
export function matchesTarget(s: Snapshot, t: Target) {
  return sameTarget(targetOf(s), t);
}

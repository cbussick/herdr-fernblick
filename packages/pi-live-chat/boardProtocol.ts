import { z } from "zod";
import { flowHandleSchema } from "./flowHandles.js";
import { flowComponentPropsSchema, flowIdSchema, flowKinds } from "./flowProtocol.js";
import { primitivePropsSchema } from "./primitiveProtocol.js";

// Boards contain structured React Flow records; tools receive bounded data, never JS.
export const MAX_BOARD_BYTES = 12 * 1024 * 1024;
export const boardIdSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const boardTitleSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^\r\n\t]+$/);
export const MAX_BOARD_TABS = 32;
export const boardTabSchema = z.object({
  id: boardIdSchema,
  title: boardTitleSchema,
  agentWorking: z.boolean().optional(),
});
export const boardTabsSchema = z.array(boardTabSchema).min(1).max(MAX_BOARD_TABS);
export type BoardTab = z.infer<typeof boardTabSchema>;
const elementIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);
const coordinate = z.number().finite().min(-1_000_000).max(1_000_000);
const dimension = z.number().finite().min(0).max(100_000);
const boardElementSchema = z
  .object({
    id: elementIdSchema,
    type: z.enum(["component", "primitive", "ink", "connection"]),
    x: coordinate,
    y: coordinate,
    width: dimension,
    height: dimension,
    isDeleted: z.boolean().optional(),
  })
  .catchall(z.json());
const boardFileSchema = z.object({
  id: z.string().min(1).max(128),
  mimeType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
  dataURL: z
    .string()
    .max(10 * 1024 * 1024)
    .regex(/^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]*={0,2}$/),
  created: z.number().finite(),
  lastRetrieved: z.number().finite().optional(),
});
export const boardSceneSchema = z.object({
  elements: z.array(boardElementSchema).max(2000),
  files: z
    .record(z.string().max(128), boardFileSchema)
    .refine((v) => Object.keys(v).length <= 32, "Too many board images"),
  background: z.string().regex(/^#[a-fA-F0-9]{6}$/),
  // Required: legacy scenes must not be reinterpreted as structured boards.
  engine: z.literal("react-flow"),
});
export type BoardScene = z.infer<typeof boardSceneSchema>;
export type BoardElement = z.infer<typeof boardElementSchema>;
export const boardGrantSchema = z.object({
  boardId: boardIdSchema,
  grantId: z.string().uuid(),
  lifetime: z.literal("connection").optional(),
  mode: z.enum(["read", "edit"]),
  revision: z.number().int().nonnegative(),
});
export type BoardGrant = z.infer<typeof boardGrantSchema>;
export const boardTargetSchema = z.object({
  runtime: z.string().uuid(),
  epoch: z.string().uuid(),
  sessionId: z.string().min(1).max(256),
});
export type BoardTarget = z.infer<typeof boardTargetSchema>;
const color = z.string().regex(/^#[a-fA-F0-9]{6}$/);
const operationContext = {
  dependsOn: z.array(elementIdSchema).max(50).optional(),
  groupId: elementIdSchema.optional(),
};
export const boardOperationSchema = z.discriminatedUnion("op", [
  z
    .object({
      ...operationContext,
      op: z.literal("create"),
      id: elementIdSchema,
      drawing: primitivePropsSchema.partial().optional(),
      kind: z.enum(["rectangle", "text", "line", "ellipse", "path", ...flowKinds, "connection"]),
      props: flowComponentPropsSchema.partial().optional(),
      parentId: flowIdSchema.nullable().optional(),
      source: flowIdSchema.optional(),
      target: flowIdSchema.optional(),
      sourceHandle: flowHandleSchema.optional(),
      targetHandle: flowHandleSchema.optional(),
      label: z.string().max(256).optional(),
      x: coordinate,
      y: coordinate,
      width: dimension.optional(),
      height: dimension.optional(),
      color: color.optional(),
    })
    .strict(),
  z
    .object({
      ...operationContext,
      op: z.literal("update"),
      id: elementIdSchema,
      drawing: primitivePropsSchema.partial().optional(),
      props: flowComponentPropsSchema.partial().optional(),
      parentId: flowIdSchema.nullable().optional(),
      source: flowIdSchema.optional(),
      target: flowIdSchema.optional(),
      sourceHandle: flowHandleSchema.optional(),
      targetHandle: flowHandleSchema.optional(),
      label: z.string().max(256).optional(),
      x: coordinate.optional(),
      y: coordinate.optional(),
      width: dimension.optional(),
      height: dimension.optional(),
      color: color.optional(),
    })
    .strict(),
  z.object({ ...operationContext, op: z.literal("delete"), id: elementIdSchema }).strict(),
]);
export type BoardOperation = z.infer<typeof boardOperationSchema>;
export const boardRequestSchema = z.object({
  type: z.literal("board-request"),
  id: z.string().uuid(),
  target: boardTargetSchema,
  grantId: z.string().uuid(),
  boardId: boardIdSchema,
  action: z.enum([
    "activate",
    "read",
    "apply",
    "revoke",
    "catalog",
    "list",
    "create",
    "rename",
    "delete",
    "read-tab",
    "apply-tab",
  ]),
  selectedBoardId: boardIdSchema.optional(),
  title: boardTitleSchema.optional(),
  offset: z.number().int().min(0).max(2000).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  includeImage: z.boolean().optional(),
  baseRevision: z.number().int().nonnegative().optional(),
  operationId: z.string().uuid().optional(),
  operations: z.array(boardOperationSchema).min(1).max(50).optional(),
});
export type BoardRequest = z.infer<typeof boardRequestSchema>;
// Private extension/backend channel. IDs are generated by the extension, never
// tool parameters; the backend derives the board from its validated peer.
export const boardControlSchema = z
  .object({
    type: z.literal("board-control"),
    id: z.string().uuid(),
    target: boardTargetSchema,
    runId: z.string().uuid(),
    action: z.enum(["begin", "grant", "end", "open", "list"]),
    lifetime: z.literal("connection").optional(),
  })
  .strict();
export type BoardControl = z.infer<typeof boardControlSchema>;
export const MAX_BOARD_PNG_BYTES = 2 * 1024 * 1024;
export const boardRunRevokeSchema = z.object({
  type: z.literal("board-run-revoke"),
  runId: z.string().uuid(),
});
export const boardReplySchema = z.object({
  type: z.literal("board-reply"),
  id: z.string().uuid(),
  ok: z.boolean(),
  error: z.string().max(1024).optional(),
  data: z.json().optional(),
});
export const boardRevokeSchema = z.object({
  type: z.literal("board-revoke"),
  grantId: z.string().uuid(),
});
const boardSnapshotRefSchema = z.object({
  id: z.string().uuid(),
  revision: z.number().int().nonnegative(),
  createdAt: z.number(),
});
export const boardStateSchema = z.object({
  id: boardIdSchema,
  revision: z.number().int().nonnegative(),
  scene: boardSceneSchema,
  updatedAt: z.number(),
  lastAuthor: z.enum(["human", "agent"]),
  snapshots: z.array(boardSnapshotRefSchema),
  access: z
    .object({
      mode: z.enum(["read", "edit"]),
      state: z.enum(["pending", "active"]),
      expiresAt: z.number().nullable(),
    })
    .nullable(),
});
export type BoardState = z.infer<typeof boardStateSchema>;

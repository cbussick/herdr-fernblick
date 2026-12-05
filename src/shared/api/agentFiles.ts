import { z } from "zod";
import { targetSchema } from "../../../packages/pi-live-chat/protocol.js";

export const agentFileRequestSchema = z.strictObject({
  target: targetSchema,
  expectedCwd: z.string().min(1).max(4096),
  path: z.string().max(4096),
});

export const agentFileResponseSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("directory"),
    entries: z.array(z.object({ name: z.string(), directory: z.boolean() })),
    truncated: z.boolean(),
  }),
  z.object({ kind: z.literal("file"), text: z.string() }),
]);
export type AgentFileResult = z.infer<typeof agentFileResponseSchema>;

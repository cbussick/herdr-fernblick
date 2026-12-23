import { z } from "zod";
import { boardIdSchema, boardTargetSchema } from "./boardProtocol.js";
import { MAX_ATTACHMENTS, MAX_TEXT, attachmentIdSchema, uploadIdSchema } from "./protocol.js";

/** Same composer limits as ordinary chat; uploadId is the legacy board PNG. */
export const boardPromptSchema = z
  .object({
    target: boardTargetSchema,
    boardId: boardIdSchema,
    revision: z.number().int().nonnegative(),
    text: z.string().trim().max(MAX_TEXT),
    attachments: z.array(attachmentIdSchema).max(MAX_ATTACHMENTS).optional(),
    uploadId: uploadIdSchema.optional(),
    requestId: z.string().uuid(),
  })
  .strict()
  .refine(
    (value) =>
      !(value.attachments && value.uploadId) &&
      Boolean(value.text || value.attachments?.length || value.uploadId),
    "Provide a message or attachments",
  );

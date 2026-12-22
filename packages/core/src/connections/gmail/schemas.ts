import { z } from "zod";
import { gmailAttachments } from "./attachments.js";

export const GMAIL_READ_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

const queryValue = z.union([z.string(), z.number(), z.boolean()]);
// Gmail repeats these parameters for several values (`metadataHeaders=From&
// metadataHeaders=Subject`), so each takes a list too; a comma-joined string
// would name one header that does not exist.
const repeatedValue = z.union([queryValue, z.array(z.string())]);
export const gmailReadQuerySchema = z.strictObject({
  q: queryValue.optional(),
  pageToken: queryValue.optional(),
  maxResults: queryValue.optional(),
  labelIds: repeatedValue.optional(),
  format: queryValue.optional(),
  metadataHeaders: repeatedValue.optional(),
  includeSpamTrash: queryValue.optional(),
  fields: queryValue.optional(),
  // users.history.list: what changed since a history id.
  startHistoryId: queryValue.optional(),
  historyTypes: repeatedValue.optional(),
  labelId: queryValue.optional(),
});
export const gmailReadSchema = z
  .object({
    path: z
      .string()
      .regex(
        /^\/gmail\/v1\/users\/me\/(?:profile|history|(?:messages|threads)(?:\/(?!send$|import$|batchModify$|batchDelete$)[a-zA-Z0-9_-]+)?)$/,
      ),
    query: gmailReadQuerySchema.optional(),
    method: z.literal("GET").optional(),
    host: z.enum(["gmail.googleapis.com", "www.googleapis.com"]).optional(),
    body: z.never().optional(),
    headers: z.never().optional(),
  })
  .strict();

export const email = z.email().regex(/^[^\s<>(),;:\\"\r\n]+@[^\s<>(),;:\\"\r\n]+$/);
const headerLine = z
  .string()
  .max(998)
  .refine((value) => !/[\r\n\x00-\x1f\x7f]/.test(value));
export const gmailMessageSchema = z
  .object({
    to: z.array(email).min(1).max(50),
    cc: z.array(email).max(50).optional(),
    bcc: z.array(email).max(50).optional(),
    attachments: gmailAttachments.optional(),
    subject: headerLine,
    body: z.string().max(1_000_000),
    inReplyTo: headerLine.regex(/^<[^<>\s]+>$/).optional(),
    threadId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional(),
  })
  .strict()
  .refine((input) => input.to.length + (input.cc?.length ?? 0) + (input.bcc?.length ?? 0) <= 50);
export type GmailMessage = z.infer<typeof gmailMessageSchema>;

export interface GmailResponse {
  status: number;
  data: unknown;
  headers: Record<string, string>;
}

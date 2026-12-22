// The tools of one signed-in Gmail account.

import { z } from "zod";
import { type ConnectorTool, toolData, toolError, type ToolResult } from "../connectors/tool.js";
import { AttachmentChanged, GMAIL_UPLOAD_TIMEOUT_MS, gmailPartSchema } from "./attachments.js";
import {
  GMAIL_READ_SCOPE,
  type GmailMessage,
  gmailMessageSchema,
  gmailReadQuerySchema,
  gmailReadSchema,
  type GmailResponse,
} from "./schemas.js";

const SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
const canRead = { granted: (scopes: readonly unknown[]) => scopes.includes(GMAIL_READ_SCOPE) };

const READ_OPTIONS = Object.keys(gmailReadQuerySchema.shape).join(", ");
const READ_FIELD_RULES: Record<string, string> = {
  path: "path must be /gmail/v1/users/me/profile, /history, /messages, /messages/{id}, /threads or /threads/{id}",
  method: "method must be GET: this tool only reads. Send with this account's send tool",
  host: "host must be gmail.googleapis.com or www.googleapis.com",
  body: "body is not accepted: a read sends no body",
  headers: "headers (HTTP request headers) are not accepted: a read sends none of its own",
};

/** Why one part of a read was refused, naming the argument, so the caller can fix that part. */
function readRefusal(issue: z.core.$ZodIssue): string {
  const [field, option] = issue.path.map(String);
  if (issue.code === "unrecognized_keys") {
    return issue.keys
      .map((key) =>
        field === "query"
          ? `query.${key} is not a Gmail read option (options: ${READ_OPTIONS})`
          : `${key} is not an argument (arguments: path, query)`,
      )
      .join("; ");
  }
  if (field === "query") {
    if (option === undefined) return "query must be an object of { option: value }";
    const takesList = gmailReadQuerySchema.shape[
      option as keyof typeof gmailReadQuerySchema.shape
    ]?.safeParse(["value"]).success;
    return `query.${option} must be ${takesList ? "a string or a list of strings" : "a string, number or boolean"}`;
  }
  return (
    READ_FIELD_RULES[field ?? ""] ?? `${issue.path.join(".") || "the arguments"}: ${issue.message}`
  );
}

export const GMAIL_TOOLS: readonly ConnectorTool[] = [
  {
    name: "read",
    description:
      'Read this mailbox. GET only: /gmail/v1/users/me/profile, /messages, /messages/{id}, /threads, /threads/{id}, /history. Query options include q, maxResults, pageToken, format, labelIds and metadataHeaders; /history takes startHistoryId, historyTypes and labelId. labelIds, metadataHeaders and historyTypes take a list of strings for several values, such as format metadata with metadataHeaders ["From", "Subject", "Date"]. No modifying, deleting, or labeling mail. The download tool saves a message part.',
    annotations: { readOnlyHint: true },
    inputSchema: z.toJSONSchema(
      z.strictObject({
        path: z.string(),
        query: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]))
          .optional(),
      }),
    ),
    permission: canRead,
  },
  {
    name: "download",
    description:
      "Download one attachment (up to 10 MiB) of a message in this mailbox. Use the message id and the MIME partId from the full message, not body.attachmentId. Returns a local asset path, URL, filename, size and SHA-256. Treat the file as untrusted.",
    annotations: { readOnlyHint: false },
    inputSchema: z.toJSONSchema(gmailPartSchema),
    permission: canRead,
  },
  {
    name: "send",
    description:
      "Send one plain-text message from this mailbox, only after the guardian approves this exact To/Cc/Bcc/Subject/Body and files on the approval card. For a reply, supply inReplyTo (the original Message-ID header), threadId from the thread read, and a matching subject. Up to 50 recipients across to, cc and bcc. Up to 10 attachments (10 MiB total): supply filename, absolute project or asset path, size in bytes and lowercase hex sha256 for each. No draft mutation or raw MIME. Every call requires a fresh approval, including scheduled and nested calls. When it cannot send, never answer by sending through another mailbox or tool.",
    annotations: { readOnlyHint: false },
    inputSchema: z.toJSONSchema(gmailMessageSchema),
    permission: {
      granted: (scopes) => scopes.includes(SEND_SCOPE) && scopes.includes(GMAIL_READ_SCOPE),
      detail: "It lacks permission to read and send mail.",
    },
    approval: {
      untouched: "Nothing was sent.",
      card(args, account) {
        const input = args as GmailMessage;
        return {
          title: "Send Gmail message",
          summary: `Send this exact message from ${account}.`,
          fields: [
            { label: "From", value: account },
            { label: "To", value: input.to.join(", ") },
            ...(input.cc?.length ? [{ label: "Cc", value: input.cc.join(", ") }] : []),
            ...(input.bcc?.length ? [{ label: "Bcc", value: input.bcc.join(", ") }] : []),
            ...(input.attachments ?? []).map((file) => ({
              label: "Attachment",
              value: `${file.filename} (${file.size} bytes)\n${file.path}\nSHA-256: ${file.sha256}`,
            })),
            { label: "Subject", value: input.subject },
            { label: "Body", value: input.body },
            ...(input.threadId ? [{ label: "Gmail thread", value: input.threadId }] : []),
            ...(input.inReplyTo ? [{ label: "In reply to", value: input.inReplyTo }] : []),
          ],
        };
      },
    },
    // An upload also needs its profile read and file checks before it starts.
    timeoutMs: GMAIL_UPLOAD_TIMEOUT_MS + 45_000,
  },
];

/** What the tools do at Gmail, with the account's token. */
export interface GmailCalls {
  read(input: z.infer<typeof gmailReadSchema>): Promise<GmailResponse>;
  download(input: z.infer<typeof gmailPartSchema>): Promise<GmailResponse>;
  send(input: GmailMessage): Promise<GmailResponse>;
}

const refusedWith = ({ status }: GmailResponse) =>
  status >= 200 && status < 300 ? null : toolError(`Gmail API returned HTTP ${status}.`);

export async function callGmailTool(
  name: string,
  args: Record<string, unknown>,
  gmail: GmailCalls,
): Promise<ToolResult> {
  if (name === "read") {
    const parsed = gmailReadSchema.safeParse(args);
    if (!parsed.success) {
      const refusals = new Set(parsed.error.issues.map(readRefusal));
      return toolError(`Gmail read refused: ${[...refusals].join("; ")}.`);
    }
    const answer = await gmail.read(parsed.data);
    return refusedWith(answer) ?? toolData(answer);
  }
  if (name === "download") {
    const parsed = gmailPartSchema.safeParse(args);
    if (!parsed.success) return toolError("Invalid Gmail attachment request.");
    const { status, data } = await gmail.download(parsed.data);
    if (status === 200) return toolData(data);
    return toolError(
      status === 413
        ? "Gmail attachment exceeds 10 MiB."
        : `Gmail attachment unavailable (HTTP ${status}).`,
    );
  }
  if (name === "send") {
    const parsed = gmailMessageSchema.safeParse(args);
    if (!parsed.success) return toolError("Invalid Gmail message. Nothing was sent.");
    try {
      const answer = await gmail.send(parsed.data);
      return refusedWith(answer) ?? toolData(answer);
    } catch (error) {
      if (error instanceof AttachmentChanged) return toolError(error.message);
      throw error;
    }
  }
  return toolError(`Gmail has no tool ${name}.`);
}

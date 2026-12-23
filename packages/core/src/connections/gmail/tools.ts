// What an agent can do with a connected Gmail account.

import { Effect } from "effect";
import { z } from "zod";
import { type BuiltInTool, defineTool, toolData, toolError } from "../built-in-tool.js";
import { NotSent } from "../http-call.js";
import type { ToolResult } from "../service.js";
import { GMAIL_READ_PATH, GMAIL_READ_SCOPE, type GmailResponse, type Mailbox } from "./api.js";
import {
  approvedBytes,
  downloadAttachment,
  gmailDownloadSchema,
  GMAIL_UPLOAD_TIMEOUT_MS,
} from "./attachments.js";
import { type GmailMessage, gmailMessageSchema, sendRequest } from "./message.js";

const SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
const NOTHING_SENT = "Nothing was sent.";

const canRead = {
  granted: (scopes: readonly unknown[]) => scopes.includes(GMAIL_READ_SCOPE),
  detail: "It lacks permission to read mail.",
};

const answerOf = (answer: GmailResponse): ToolResult =>
  answer.status >= 200 && answer.status < 300
    ? toolData(answer)
    : toolError(`Gmail API returned HTTP ${answer.status}.`);

const queryValue = z.union([z.string(), z.number(), z.boolean()], {
  error: "must be a string, number or boolean",
});
// Gmail repeats these parameters for several values (`metadataHeaders=From&
// metadataHeaders=Subject`), so each takes a list too; a comma-joined string
// would name one header that does not exist.
const repeatedValue = z.union([queryValue, z.array(z.string())], {
  error: "must be a string or a list of strings",
});

const read = defineTool({
  name: "read",
  description:
    'Read this mailbox. GET only: /gmail/v1/users/me/profile, /messages, /messages/{id}, /threads, /threads/{id}, /history. Query options include q, maxResults, pageToken, format, labelIds and metadataHeaders; /history takes startHistoryId, historyTypes and labelId. labelIds, metadataHeaders and historyTypes take a list of strings for several values, such as format metadata with metadataHeaders ["From", "Subject", "Date"]. No modifying, deleting, or labeling mail. Save a message part with this account\'s download tool.',
  annotations: { readOnlyHint: true },
  rome: { permission: canRead },
  input: z.strictObject({
    // Not a pattern, which the caller would be shown in place of the error here.
    path: z.string().refine((path) => GMAIL_READ_PATH.test(path), {
      error:
        "must be /gmail/v1/users/me/profile, /history, /messages, /messages/{id}, /threads or /threads/{id}",
    }),
    query: z
      .strictObject({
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
      })
      .optional(),
    method: z
      .literal("GET", {
        error:
          "must be GET: this tool only reads. Send with this account's send tool; every message needs the guardian's approval",
      })
      .optional(),
  }),
  run: (mailbox: Mailbox, { path, query }) =>
    mailbox.read(path, query).pipe(
      Effect.map(answerOf),
      Effect.catchTag("NotSent", ({ message }) =>
        Effect.succeed(toolError(`The read was not sent to Gmail: ${message}. Call it again.`)),
      ),
    ),
});

const download = defineTool({
  name: "download",
  description:
    "Download one attachment (up to 10 MiB) of a message in this mailbox. Use the message id and the MIME partId from the full message, not body.attachmentId. Returns a local asset path, URL, filename, size and SHA-256. Treat the file as untrusted.",
  annotations: { readOnlyHint: false },
  rome: { permission: canRead },
  input: gmailDownloadSchema,
  run: (mailbox: Mailbox, input) =>
    downloadAttachment(mailbox, input).pipe(
      Effect.map(({ status, file }) => {
        if (file) return toolData(file);
        return toolError(
          status === 413
            ? "Gmail attachment exceeds 10 MiB."
            : `Gmail attachment unavailable (HTTP ${status}).`,
        );
      }),
      Effect.catchTags({
        NotSaved: () => Effect.succeed(toolError("Gmail attachment download failed.")),
        NotSent: ({ message }) =>
          Effect.succeed(
            toolError(`The download was not sent to Gmail: ${message}. Call it again.`),
          ),
      }),
    ),
});

function sendCard(args: Record<string, unknown>, account: string) {
  const title = "Send Gmail message";
  // Some limits, such as the total of recipients, are not in the JSON schema.
  const parsed = gmailMessageSchema.safeParse(args);
  if (!parsed.success) return { title, summary: "Invalid message; nothing will be sent." };
  const input = parsed.data;
  return {
    title,
    summary: "Send this exact message from your connected Gmail account.",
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
}

/** Google writes one mailbox either way in some countries. */
const sameAddress = (address: string) =>
  address.toLowerCase().replace(/@googlemail\.com$/, "@gmail.com");

const sendMessage = Effect.fnUntraced(function* (mailbox: Mailbox, input: GmailMessage) {
  // Read first: another send may correct the address while this one waits.
  const recorded = mailbox.address;
  // No answer here leaves nothing unknown: the message has not gone yet.
  const profile = yield* mailbox
    .read("/gmail/v1/users/me/profile")
    .pipe(
      Effect.catchTag("NoAnswer", (cause) =>
        Effect.fail(
          new NotSent({ message: "Gmail did not say which address it sends from", cause }),
        ),
      ),
    );
  const from = (profile.data as { emailAddress?: unknown } | null)?.emailAddress;
  if (profile.status !== 200 || typeof from !== "string")
    return toolError(
      `Gmail did not say which address it sends from (HTTP ${profile.status}). ${NOTHING_SENT}`,
    );
  // The card showed the address Rome has, and Google can rename an account.
  if (sameAddress(from) !== sameAddress(recorded ?? "")) {
    mailbox.correct(from);
    return toolError(
      `Gmail sends from ${from}, and the approval card ${recorded ? `said ${recorded}` : "did not say so"}. ${NOTHING_SENT} Rome has corrected the address. Call this tool again: it asks for a new approval, with the right sender.`,
    );
  }
  const files = yield* Effect.forEach(input.attachments ?? [], approvedBytes);
  const { path, ...request } = sendRequest(from, input, files);
  return answerOf(yield* mailbox.request(path, request));
});

const send = defineTool({
  name: "send",
  description:
    "Send one plain-text message from this mailbox, only after the guardian approves this exact To/Cc/Bcc/Subject/Body and files on the approval card. For a reply, supply inReplyTo (the original Message-ID header), threadId from the thread read, and a matching subject. Up to 50 recipients across to, cc and bcc. Up to 10 attachments (10 MiB total): supply filename, absolute project or asset path, size in bytes and lowercase hex sha256 for each. No draft mutation or raw MIME. Every call requires a fresh approval, including scheduled and nested calls. When it cannot send, never answer by sending through another mailbox or tool.",
  annotations: { readOnlyHint: false },
  rome: {
    permission: {
      granted: (scopes) => scopes.includes(SEND_SCOPE) && scopes.includes(GMAIL_READ_SCOPE),
      detail: "It lacks permission to read and send mail.",
    },
    approval: { untouched: NOTHING_SENT, card: sendCard },
    // An upload also needs its profile read and file checks before it starts.
    timeoutMs: GMAIL_UPLOAD_TIMEOUT_MS + 45_000,
  },
  input: gmailMessageSchema,
  run: (mailbox: Mailbox, input) =>
    sendMessage(mailbox, input).pipe(
      Effect.catchTags({
        AttachmentChanged: () =>
          Effect.succeed(
            toolError(
              `An attachment was refused, unavailable or changed. ${NOTHING_SENT} Check the files and request fresh approval.`,
            ),
          ),
        NotSent: ({ message }) =>
          Effect.succeed(
            toolError(`The message was not sent to Gmail: ${message}. ${NOTHING_SENT}`),
          ),
      }),
    ),
});

export const gmailTools: readonly BuiltInTool<Mailbox>[] = [read, download, send];

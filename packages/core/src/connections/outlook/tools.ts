// What an agent can do with a connected Outlook account.

import { Effect } from "effect";
import { z } from "zod";
import { type BuiltInTool, defineTool, toolData, toolError } from "../built-in-tool.js";
import { NotSent } from "../http-call.js";
import type { ToolResult } from "../service.js";
import {
  hasScope,
  type Mailbox,
  OUTLOOK_QUERY_KEYS,
  OUTLOOK_READ_PATH,
  type OutlookResponse,
  outlookSenderAddress,
} from "./api.js";

const NOTHING_SENT = "Nothing was sent.";

/** Graph's own error code, such as `syncStateNotFound`, when its body names one. */
function graphErrorCode(data: unknown): string | null {
  const code = (data as { error?: { code?: unknown } } | null)?.error?.code;
  return typeof code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : null;
}

function answerOf(answer: OutlookResponse): ToolResult {
  const { status, data } = answer;
  if (status >= 200 && status < 300) return toolData(answer);
  const code = graphErrorCode(data);
  return toolError(`Microsoft Graph returned HTTP ${status}${code ? ` (${code})` : ""}.`);
}

const read = defineTool({
  name: "read",
  description:
    "Read this mailbox through Microsoft Graph. GET only: /v1.0/me, /v1.0/me/messages, /v1.0/me/messages/{id}, /v1.0/me/mailFolders, /v1.0/me/mailFolders/{id}, /v1.0/me/mailFolders/{id}/messages, /v1.0/me/mailFolders/{id}/messages/delta. Query options: $select, $filter, $search, $top, $skip, $orderby, $count, and for the delta $deltatoken, $skiptoken and changeType. No modifying, moving, deleting or flagging mail, and no attachments. Calendar, contacts and other Graph APIs are not available.",
  annotations: { readOnlyHint: true },
  rome: {
    permission: {
      granted: (scopes) => hasScope(scopes, "Mail.Read"),
      detail: "It lacks permission to read mail.",
    },
  },
  input: z.strictObject({
    // Not a pattern, which the caller would be shown in place of the error here.
    path: z.string().refine((path) => OUTLOOK_READ_PATH.test(path), {
      error:
        "must be /v1.0/me, /v1.0/me/messages, /v1.0/me/messages/{id}, /v1.0/me/mailFolders, or a folder's own path or messages",
    }),
    query: z
      .partialRecord(
        z.enum(OUTLOOK_QUERY_KEYS),
        z.union([z.string(), z.number(), z.boolean()], {
          error: "must be a string, number or boolean",
        }),
      )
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
        Effect.succeed(toolError(`The read was not sent to Outlook: ${message}. Call it again.`)),
      ),
    ),
});

const email = z.email().regex(/^[^\s<>(),;:\\"\r\n]+@[^\s<>(),;:\\"\r\n]+$/);
const messageSchema = z.strictObject({
  to: z.array(email).min(1).max(50),
  subject: z
    .string()
    .max(998)
    .regex(/^[^\x00-\x1f\x7f]*$/),
  body: z.string().max(1_000_000),
});
type OutlookMessage = z.infer<typeof messageSchema>;

function sendCard(args: Record<string, unknown>, account: string) {
  const title = "Send Outlook message";
  // The JSON schema counts a long subject's characters another way.
  const parsed = messageSchema.safeParse(args);
  if (!parsed.success) return { title, summary: "Invalid message; nothing will be sent." };
  const { to, subject, body } = parsed.data;
  return {
    title,
    summary: "Send this exact message from your connected Outlook account.",
    fields: [
      { label: "From", value: account },
      { label: "To", value: to.join(", ") },
      { label: "Subject", value: subject },
      { label: "Body", value: body },
    ],
  };
}

const sendMessage = Effect.fnUntraced(function* (
  mailbox: Mailbox,
  { to, subject, body }: OutlookMessage,
) {
  // Read first: another send may correct the address while this one waits.
  const recorded = mailbox.address;
  // No answer here leaves nothing unknown: the message has not gone yet.
  const profile = yield* mailbox
    .read("/v1.0/me")
    .pipe(
      Effect.catchTag("NoAnswer", (cause) =>
        Effect.fail(
          new NotSent({ message: "Outlook did not say which address it sends from", cause }),
        ),
      ),
    );
  const sender = outlookSenderAddress(profile.data);
  if (profile.status !== 200 || !sender)
    return toolError(
      `Outlook did not say which address it sends from (HTTP ${profile.status}). ${NOTHING_SENT}`,
    );
  // The card showed the address Rome has, and Microsoft's sign-in may give another one.
  if (sender !== recorded?.toLowerCase()) {
    mailbox.correct(sender);
    return toolError(
      `Outlook sends from ${sender}, and the approval card ${recorded ? `said ${recorded}` : "did not say so"}. ${NOTHING_SENT} Rome has corrected the address. Call this tool again: it asks for a new approval, with the right sender.`,
    );
  }
  // Only the plain-text fields the card shows: no Cc, Bcc, attachments or headers.
  return answerOf(
    yield* mailbox.request("/v1.0/me/sendMail", {
      method: "POST",
      body: {
        message: {
          subject,
          body: { contentType: "Text", content: body },
          toRecipients: to.map((address) => ({ emailAddress: { address } })),
        },
        saveToSentItems: true,
      },
    }),
  );
});

const send = defineTool({
  name: "send",
  description:
    "Send one new plain-text message from this mailbox, only after the guardian approves this exact To/Subject/Body on the approval card. To answer a message, send a new message to its sender with a matching subject; it is not threaded as an Outlook reply. No attachments, Cc, Bcc or drafts. Every call requires a fresh approval, including scheduled and nested calls. When it cannot send, never answer by sending through another mailbox or tool.",
  annotations: { readOnlyHint: false },
  rome: {
    permission: {
      granted: (scopes) => hasScope(scopes, "Mail.Send") && hasScope(scopes, "User.Read"),
      detail: "It lacks permission to send mail.",
    },
    approval: { untouched: NOTHING_SENT, card: sendCard },
  },
  input: messageSchema,
  run: (mailbox: Mailbox, input) =>
    sendMessage(mailbox, input).pipe(
      Effect.catchTag("NotSent", ({ message }) =>
        Effect.succeed(
          toolError(`The message was not sent to Outlook: ${message}. ${NOTHING_SENT}`),
        ),
      ),
    ),
});

export const outlookTools: readonly BuiltInTool<Mailbox>[] = [read, send];

// What an agent can do with a connected Outlook account.

import { Effect } from "effect";
import { z } from "zod";
import { type BuiltInTool, defineTool, toolData, toolError } from "../built-in-tool.js";
import { NotSent } from "../http-call.js";
import type { ToolResult } from "../service.js";
import { hasScope, type Mailbox, OUTLOOK_READ_PATH, type OutlookResponse } from "./api.js";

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
    path: z.string().regex(OUTLOOK_READ_PATH, {
      error:
        "must be /v1.0/me, /v1.0/me/messages, /v1.0/me/messages/{id}, /v1.0/me/mailFolders, or a folder's own path or messages",
    }),
    query: z
      .partialRecord(
        z.enum([
          "$select",
          "$filter",
          "$search",
          "$top",
          "$skip",
          "$orderby",
          "$count",
          // A folder's message delta, which is how new mail is caught up.
          "$deltatoken",
          "$skiptoken",
          "changeType",
        ]),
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
        Effect.succeed(toolError(`The read was not sent to Outlook: ${message}.`)),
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
  const { to, subject, body } = args as OutlookMessage;
  return {
    title: "Send Outlook message",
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
  const { mail, userPrincipalName } = (profile.data ?? {}) as Record<string, unknown>;
  const addresses = [mail, userPrincipalName].flatMap((each) =>
    typeof each === "string" && each ? [each.toLowerCase()] : [],
  );
  if (profile.status !== 200 || !addresses.length)
    return toolError(
      `Outlook did not say which address it sends from (HTTP ${profile.status}). ${NOTHING_SENT}`,
    );
  // The card shows the address the account was connected with, and Microsoft can
  // rename an account.
  if (!addresses.includes(String(mailbox.address ?? "").toLowerCase()))
    return toolError(
      `Outlook now sends from ${addresses[0]}, not from the approved ${mailbox.address ?? "account"}. ${NOTHING_SENT} Ask the guardian to reconnect Outlook in Settings → Connections, then request fresh approval.`,
    );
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

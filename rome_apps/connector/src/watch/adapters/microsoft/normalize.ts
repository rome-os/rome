import type { OutlookMessage } from "../../../api/mail-events.js";
// A new message in the Outlook inbox in the common shape. The stored event
// names only the message, so its sender, recipients, preview and headers are
// read from Graph through core's `core:outlook_read`, then described by the
// same rules as Gmail's mail (sender, how it is addressed, lists, bulk).

import { drop, labelsOf, obj, str } from "../../shared/event.js";
import { BULK_PRECEDENCE, isAutomatedSender } from "../../shared/mail.js";
import { excerptOf, subjectOf } from "../../shared/text.js";
import type { AddressedTo, Json, Normalized } from "../../types.js";
import { MICROSOFT_PROVIDER, OUTLOOK_READ_ACTION, type SyncContext } from "./sync.js";

/** What a follower needs of a message, and no body beyond Graph's preview. */
const SELECT = [
  "id",
  "conversationId",
  "receivedDateTime",
  "subject",
  "from",
  "sender",
  "toRecipients",
  "ccRecipients",
  "bodyPreview",
  "webLink",
  "isDraft",
  "inferenceClassification",
  "internetMessageHeaders",
].join(",");

/** A Graph recipient's address, lower-cased. */
const addressOf = (recipient: unknown) =>
  str(obj(obj(recipient).emailAddress).address)?.toLowerCase();

/** `Name <address>`, as a mail header names a person. */
function personOf(recipient: unknown): string | undefined {
  const { name, address } = obj(obj(recipient).emailAddress);
  const named = str(name);
  const at = str(address);
  if (named && at && named.toLowerCase() !== at.toLowerCase()) return `${named} <${at}>`;
  return at ?? named;
}

const addressesOf = (recipients: unknown) =>
  (Array.isArray(recipients) ? recipients : [])
    .map(addressOf)
    .filter((address): address is string => Boolean(address));

/** The message's internet headers, by lower-case name. */
function headersOf(message: Json): Map<string, string> {
  const out = new Map<string, string>();
  const raw = message.internetMessageHeaders;
  for (const header of Array.isArray(raw) ? raw.map(obj) : []) {
    const name = str(header.name);
    if (name && typeof header.value === "string") out.set(name.toLowerCase(), header.value);
  }
  return out;
}

/**
 * The message `payload` names, in the common shape, or why it is not an event.
 * Throws when Graph could not be read, so the event is tried again.
 */
export async function normalizeOutlookMail(
  ctx: Pick<SyncContext, "runAction">,
  payload: OutlookMessage,
  account: string,
): Promise<Normalized> {
  const messageId = payload.messageId;
  // Graph's ids are base64. A `+` or `/` is sent percent-encoded, as one path
  // segment; no `.` is let through, so no id can climb out of the path.
  if (!messageId || !/^[A-Za-z0-9_=+/-]+$/.test(messageId)) return drop("no message id");
  const me = account.toLowerCase();
  // A follow of the mailbox Outlook connected before reads only that mailbox's mail: the
  // connection may read another one now.
  const mailbox = str(payload.emailAddress);
  if (mailbox && mailbox.toLowerCase() !== me) return drop("mail of another mailbox");
  const result = (await ctx.runAction(OUTLOOK_READ_ACTION, {
    path: `/v1.0/me/messages/${encodeURIComponent(messageId)}`,
    query: { $select: SELECT },
  })) as { status: string; data?: unknown; error?: string };
  if (result.status !== "ok") {
    // Deleted before it was read: nothing left to tell.
    if (/HTTP 404\b/.test(result.error ?? "")) return drop("message is gone");
    throw new Error(`Outlook message could not be read: ${result.error ?? result.status}`);
  }
  const message = obj(obj(result.data).data);
  const stableMessageId = str(message.id) ?? messageId;
  if (message.isDraft === true) return drop("a draft");
  const head = headersOf(message);
  const from = message.from ?? message.sender;
  const sender = addressOf(from);
  const to = addressesOf(message.toRecipients);
  const cc = addressesOf(message.ccRecipients);
  const subject = subjectOf(str(message.subject));
  const excerpt = excerptOf(str(message.bodyPreview));
  const addressedTo: AddressedTo = to.includes(me) ? "direct" : cc.includes(me) ? "copy" : "other";
  const url = str(message.webLink);
  const actor = personOf(from);
  return {
    keep: true,
    event: {
      id: `${MICROSOFT_PROVIDER}:${me}:${stableMessageId}`,
      source: MICROSOFT_PROVIDER,
      kind: "new_mail",
      connectionId: String((result.data as { connectionId?: string })?.connectionId ?? ""),
      messageId: stableMessageId,
      threadId: str(message.conversationId),
      occurredAt: Date.parse(String(message.receivedDateTime)) || Date.now(),
      ...(actor ? { actor } : {}),
      ...(subject ? { subject } : {}),
      ...(url?.startsWith("https://") ? { url } : {}),
      ...(excerpt ? { excerpt } : {}),
      byYou: sender === me,
      addressedTo,
      labels: labelsOf(
        // Outlook's Focused Inbox put it under Other.
        message.inferenceClassification === "other" && "not-focused",
        sender !== undefined && isAutomatedSender(sender) && "automated",
        (head.has("list-unsubscribe") || head.has("list-id")) && "mailing-list",
        BULK_PRECEDENCE.test(head.get("precedence")?.trim() ?? "") && "bulk",
      ),
    },
  };
}

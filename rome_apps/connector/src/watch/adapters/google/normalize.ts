import type { GmailMessage } from "../../../api/mail-events.js";
// A new message in the Google mailbox in the common shape. The stored event
// names only the message, so its headers and snippet are read from Gmail
// through core's `core:gmail_read`, then read by the same rules as Gmail's
// other events (sender, how it is addressed, tabs, lists).

import { drop, str } from "../../shared/event.js";
import type { Json, Normalized } from "../../types.js";
import { normalizeGmail } from "./gmail-message.js";
import { GMAIL_READ_ACTION, GOOGLE_PROVIDER, type SyncContext } from "./sync.js";

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
};

/** Gmail's snippet escapes HTML; an excerpt is plain text. */
const unescape = (text: string) =>
  text.replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity] ?? entity);

/**
 * The message `payload` names, in the common shape, or why it is not an event.
 * Throws when Gmail could not be read, so the event is tried again.
 */
export async function normalizeGoogleMail(
  ctx: Pick<SyncContext, "runAction">,
  payload: GmailMessage,
  account: string,
): Promise<Normalized> {
  const messageId = payload.messageId;
  if (!messageId || !/^[A-Za-z0-9_-]+$/.test(messageId)) return drop("no message id");
  // A follow of the mailbox Google connected before reads only that mailbox's mail: the
  // connection may read another one now.
  const mailbox = str(payload.emailAddress);
  if (mailbox && mailbox.toLowerCase() !== account.toLowerCase())
    return drop("mail of another mailbox");
  const result = (await ctx.runAction(GMAIL_READ_ACTION, {
    path: `/gmail/v1/users/me/messages/${messageId}`,
    // Every header, and the snippet; no body.
    query: { format: "metadata" },
  })) as { status: string; data?: unknown; error?: string };
  if (result.status !== "ok") {
    // Deleted before it was read: nothing left to tell.
    if (result.error?.includes("HTTP 404")) return drop("message is gone");
    throw new Error(`Gmail message could not be read: ${result.error ?? result.status}`);
  }
  const message = ((result.data ?? {}) as { data?: Json }).data ?? {};
  const read = normalizeGmail(
    {
      message_id: str(message.id) ?? messageId,
      thread_id: str(message.threadId) ?? payload.threadId,
      label_ids: Array.isArray(message.labelIds) ? message.labelIds : payload.labelIds,
      payload: message.payload,
      message_text: typeof message.snippet === "string" ? unescape(message.snippet) : undefined,
    },
    { address: account },
  );
  if (!read.keep) return read;
  return {
    keep: true,
    event: {
      ...read.event,
      connectionId: String((result.data as { connectionId?: string })?.connectionId ?? ""),
      messageId,
      threadId: str(message.threadId) ?? payload.threadId,
      occurredAt: Number(message.internalDate) || Date.now(),
      id: `${GOOGLE_PROVIDER}:${account.toLowerCase()}:${messageId}`,
      source: GOOGLE_PROVIDER,
    },
  };
}

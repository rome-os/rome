import { createHash } from "node:crypto";
import { z } from "@rome-os/app-runtime";
import { GMAIL_NEW_MESSAGE_EVENT, OUTLOOK_NEW_MESSAGE_EVENT } from "./topic.js";

const text = z.string().regex(/\S/);
export const gmailMessage = z.looseObject({
  emailAddress: text,
  messageId: text,
  threadId: z.string().optional(),
  labelIds: z.array(z.string()).optional(),
  historyId: z.string().optional(),
});
export const outlookMessage = z.looseObject({
  emailAddress: text,
  mailboxId: text,
  messageId: text,
});

/** The same message in another mailbox is a different event. Graph addresses can change. */
export function mailIdentity(topic: string, payload: unknown): { id?: string } {
  if (topic === GMAIL_NEW_MESSAGE_EVENT) {
    const mail = gmailMessage.parse(payload);
    return { id: messageKey(mail.emailAddress, mail.messageId) };
  }
  if (topic === OUTLOOK_NEW_MESSAGE_EVENT) {
    const mail = outlookMessage.parse(payload);
    return { id: messageKey(mail.mailboxId, mail.messageId) };
  }
  return {};
}

function messageKey(mailbox: string, message: string): string {
  return createHash("sha256")
    .update(JSON.stringify([mailbox.trim().toLowerCase(), message]))
    .digest("hex");
}

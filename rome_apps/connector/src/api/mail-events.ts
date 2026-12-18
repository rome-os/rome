import { z } from "@rome-os/app-runtime";
import { GMAIL_NEW_MESSAGE_EVENT, OUTLOOK_NEW_MESSAGE_EVENT } from "./topic.js";

function defineMail<S extends z.ZodType>(
  topic: string,
  schema: S,
  identity: (mail: z.input<S>) => string,
) {
  return {
    topic,
    schema,
    encode(payload: z.input<S>) {
      return { topic, eventId: identity(payload), payloadJson: JSON.stringify(payload) };
    },
  };
}

const text = z.string().regex(/\S/);
export const gmailMessage = defineMail(
  GMAIL_NEW_MESSAGE_EVENT,
  z.object({
    emailAddress: text,
    messageId: text,
    threadId: z.string().optional(),
    labelIds: z.array(z.string()).optional(),
    historyId: z.string().optional(),
  }),
  (mail) => `google:${mail.emailAddress.trim().toLowerCase()}:${mail.messageId}`,
);

export const outlookMessage = defineMail(
  OUTLOOK_NEW_MESSAGE_EVENT,
  z.object({
    emailAddress: text,
    mailboxId: text,
    messageId: text,
  }),
  (mail) => `microsoft:${mail.mailboxId.trim().toLowerCase()}:${mail.messageId}`,
);

export type GmailMessage = z.output<typeof gmailMessage.schema>;
export type OutlookMessage = z.output<typeof outlookMessage.schema>;

import type { ChannelMessage, ChatId, OutgoingMessage } from "@rome-os/app-runtime";
import { settled } from "../../actor/messaging-client.js";
import type { Message } from "../../messaging/message.js";
import { EmailAdapter, type EmailAdapterDeps } from "./email.js";

/** An `EmailAdapter` as a test drives it: with promises, and handing each
 *  message to the handler `onInbound` was last given. */
export function emailMailbox(deps: EmailAdapterDeps) {
  const adapter = new EmailAdapter(deps);
  let hear: (message: Message) => Promise<void> = async () => {};
  return {
    onInbound: (handler: typeof hear): void => {
      hear = handler;
    },
    start: () => settled(adapter.start),
    ingestInbound: (rawBody: string, signature: string) =>
      settled(adapter.ingestInbound(rawBody, signature, (message) => void hear(message))),
    send: (chatId: ChatId, message: OutgoingMessage) => settled(adapter.send(chatId, message)),
    saveIncomingAttachments: (message: ChannelMessage) => adapter.saveIncomingAttachments(message),
  };
}

import type { MessageReplyReference } from "@rome-os/app-runtime";
import type { PromptMessage, UnseenMessage } from "./prompt-facts.js";
import {
  currentMessageSection,
  type MessageFields,
  messageElement,
  replyContextSection,
} from "./reply-context.js";

/** How many of the messages the agent has not seen a turn's prompt carries.
 *  The rest are counted, not shown. */
export const CATCH_UP_LIMIT = 20;

/** One message of the context a turn's prompt opens with. `key` tells the
 *  messages apart, so the one replied to is not shown twice. */
interface ContextMessage {
  key: string;
  fields: MessageFields;
  text: string;
}

/** What the agent reads of `message`. A message read from the platform has
 *  no id of Rome's, so its negative one is left out. */
function fieldsOf(message: PromptMessage): MessageFields {
  return {
    id: message.id > 0 ? message.id : null,
    at: message.at,
    from: message.sender,
    who: message.who,
  };
}

function contextMessage(message: PromptMessage): ContextMessage {
  return { key: String(message.id), fields: fieldsOf(message), text: message.text };
}

function contextLine(message: ContextMessage): string {
  return messageElement(message.fields, message.text);
}

/**
 * A turn's prompt with what the agent catches up on ahead of it: the messages
 * said where its session stands that it has not seen, the last 20 shown and
 * the rest counted, after the message that started the thread when a message
 * of Rome's quotes one from outside it, then the message the turn replies to,
 * then the earlier messages of the platform thread the turn's message is in
 * when they are read, then the turn's own message with what Rome knows of it.
 * Each message reads as {@link messageElement} writes it. The message replied
 * to is not repeated among the unseen ones. With nothing to catch up on and
 * no message of Rome's to answer, the prompt is unchanged.
 */
export function catchUpPrompt(
  prompt: string,
  facts: {
    unseen: readonly UnseenMessage[];
    /** The message the turn replies to, as Rome holds it, or null when Rome holds none. */
    quoted?: PromptMessage | null;
    /** The platform's reference to the message the turn replies to. */
    replyTo?: MessageReplyReference;
    /** The message the turn answers, as Rome holds it, or null when Rome holds none. */
    current?: PromptMessage | null;
    /** The earlier messages of the platform thread the turn's message was
     *  said in, oldest first, when the session reads them this turn. */
    inThread?: readonly PromptMessage[];
    /** The thread's latest replies before the turn's message are not among
     *  {@link inThread}: more was said than one read holds. */
    inThreadCut?: boolean;
    /** The platform thread's earlier messages were to be read this turn and
     *  could not be: the model is told, so it does not answer as if the
     *  thread held nothing. */
    inThreadUnread?: boolean;
  },
): string {
  const { unseen } = facts;
  const shown = unseen.slice(-CATCH_UP_LIMIT);
  // Rome's first message in a thread quotes the message that started it, said
  // in the chat outside the thread. No message in the thread is a starter.
  const threadStarter =
    unseen.find((message) => message.fromRome && message.quotesOutside)?.quoted ?? null;
  const repliedTo: ContextMessage | null = facts.quoted
    ? contextMessage(facts.quoted)
    : facts.replyTo?.content
      ? {
          key: `runtime-reply:${facts.replyTo.messageId}`,
          fields: { from: facts.replyTo.senderName },
          text: facts.replyTo.content,
        }
      : null;
  const omitted = unseen.length - shown.length;
  const notifications = [
    ...(threadStarter ? [contextMessage(threadStarter)] : []),
    ...shown.map(contextMessage),
  ].filter(
    (message) =>
      message.key !== repliedTo?.key &&
      !(facts.current && message.key === String(facts.current.id)),
  );
  const current = facts.current ? fieldsOf(facts.current) : null;

  const sections: string[] = [];
  if (notifications.length > 0 || omitted > 0) {
    sections.push(
      "<conversation_context>",
      ...(omitted > 0 ? [`[${omitted} earlier messages omitted]`] : []),
      ...notifications.map(contextLine),
      "</conversation_context>",
    );
  }
  if (facts.inThreadUnread) {
    sections.push(
      "<thread_messages>",
      "[the earlier messages of this thread could not be read; say so rather than answer as if the thread held nothing]",
      "</thread_messages>",
    );
  } else if (facts.inThread?.length) {
    sections.push(
      "<thread_messages>",
      ...facts.inThread.map((message) => contextLine(contextMessage(message))),
      ...(facts.inThreadCut ? ["[later replies in this thread were not shown]"] : []),
      "</thread_messages>",
    );
  }
  if (repliedTo) sections.push(...replyContextSection(contextLine(repliedTo)));
  if (sections.length === 0 && !current) return prompt;
  sections.push(...currentMessageSection(prompt, current));
  return sections.join("\n");
}

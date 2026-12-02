// The prompt blocks that carry a replied-to message to the agent. Channel
// inbound replies and WebChat replies both build their block here, so the
// agent reads one format wherever the reply came from.

import { xmlAttr } from "./prompt.js";

/** One quoted line: `[ISO] Sender: text`. The timestamp is left out when the message has none. */
export function replyContextLine(message: {
  createdAt?: Date;
  sender: string;
  text: string;
}): string {
  const timestamp = message.createdAt ? `[${message.createdAt.toISOString()}] ` : "";
  return `${timestamp}${message.sender}: ${message.text}`;
}

/** The `<reply_context>` block around an already formatted line, one string per line. */
export function replyContextSection(line: string): string[] {
  return ["<reply_context>", line, "</reply_context>"];
}

/** The `<current_message>` block around the turn's prompt, one string per
 *  line. `from` is the name the message showed and `who` who Rome knows the
 *  sender to be, each an attribute when given. */
export function currentMessageSection(
  prompt: string,
  sender?: { name?: string | null; who?: string | null } | null,
): string[] {
  const attrs = [
    sender?.name ? ` from="${xmlAttr(sender.name)}"` : "",
    sender?.who ? ` who="${xmlAttr(sender.who)}"` : "",
  ].join("");
  return [`<current_message${attrs}>`, sealed(prompt), "</current_message>"];
}

/** `prompt` with any `current_message` tag in it escaped, so the text a
 *  sender writes cannot close its block and open one that names someone else. */
function sealed(prompt: string): string {
  return prompt.replace(/<(\/?\s*current_message)/gi, "&lt;$1");
}

/** Puts a replied-to line ahead of the prompt it answers, naming its `sender` when given. */
export function withReplyContext(
  prompt: string,
  line: string,
  sender?: Parameters<typeof currentMessageSection>[1],
): string {
  return [...replyContextSection(line), ...currentMessageSection(prompt, sender)].join("\n");
}

/** `text` with any tag of the comment blocks in it escaped, so a quote or a
 *  note cannot close its block and open another. */
function sealedComment(text: string): string {
  return text.replace(/<(\/?\s*(?:comments|comment|quote|note|current_message)\b)/gi, "&lt;$1");
}

/** The `<comments>` block for the comments the sender sent with their message,
 *  one string per line. Each comment holds its quoted lines, formatted by
 *  {@link replyContextLine}, and its note. */
export function commentsSection(comments: { quotes: string[]; note: string }[]): string[] {
  return [
    "<comments>",
    "The sender selected these parts of earlier messages and commented on them. Each comment quotes what was selected, one quote per message, and its note says what they think or ask about it.",
    ...comments.flatMap((comment) => [
      "<comment>",
      ...comment.quotes.map((quote) => `<quote>${sealedComment(quote)}</quote>`),
      ...(comment.note.trim() ? [`<note>${sealedComment(comment.note.trim())}</note>`] : []),
      "</comment>",
    ]),
    "</comments>",
  ];
}

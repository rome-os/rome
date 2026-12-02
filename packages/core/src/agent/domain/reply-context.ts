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
 *  line. `from` is the name the message showed, `who` who Rome knows the
 *  sender to be and `platform` the platform they wrote on, each an attribute
 *  when given. */
export function currentMessageSection(
  prompt: string,
  sender?: { name?: string | null; who?: string | null; platform?: string | null } | null,
): string[] {
  const attrs = [
    sender?.name ? ` from="${xmlAttr(sender.name)}"` : "",
    sender?.who ? ` who="${xmlAttr(sender.who)}"` : "",
    sender?.platform ? ` platform="${xmlAttr(sender.platform)}"` : "",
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

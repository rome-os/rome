// How a message reads to the agent. Every block that hands the agent
// messages, catch-up, a platform thread, the message replied to, a handoff's
// recent messages and the turn's own message, writes each one here, so the
// agent reads one schema wherever a message came from.

import { xmlAttr } from "./prompt.js";

/** What Rome knows of a message besides its text. A field Rome does not know
 *  is left out of the tag. */
export interface MessageFields {
  /** Rome's id for the message in its chat. */
  id?: string | number | null;
  /** When the message was said. */
  at?: Date | null;
  /** The name the message showed for its sender. The sender chose it, so it
   *  proves nothing. */
  from?: string | null;
  /** Who Rome knows the sender to be, worded for the agent to read as is.
   *  Kept apart from `from`, so no name a sender picks can pass for it. */
  who?: string | null;
}

/** `fields` as the attributes of a message's tag, in schema order. */
function attributes(fields: MessageFields | null | undefined): string {
  if (!fields) return "";
  const from = fields.from?.replace(/\s+/g, " ").trim();
  const who = fields.who?.trim();
  return [
    fields.id != null && fields.id !== "" ? ` id="${xmlAttr(String(fields.id))}"` : "",
    fields.at ? ` at="${fields.at.toISOString()}"` : "",
    from ? ` from="${xmlAttr(from)}"` : "",
    who ? ` who="${xmlAttr(who)}"` : "",
  ].join("");
}

/** `text` with its markup escaped, so nothing a sender writes closes the
 *  tag it sits in or opens another. */
function escaped(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** One message the agent reads: `<message id at from who>text</message>`. */
export function messageElement(fields: MessageFields, text: string): string {
  return `<message${attributes(fields)}>${escaped(text)}</message>`;
}

/** The `<reply_context>` block around the replied-to message's element, one
 *  string per line. */
export function replyContextSection(element: string): string[] {
  return ["<reply_context>", element, "</reply_context>"];
}

/** The turn's own message, one string per line: its prompt in a
 *  `<current_message>` tag with the fields of {@link messageElement}. The
 *  prompt keeps Rome's own markup, such as a skill's expansion, so only a
 *  `current_message` tag in it is escaped. */
export function currentMessageSection(prompt: string, fields?: MessageFields | null): string[] {
  return [`<current_message${attributes(fields)}>`, sealed(prompt), "</current_message>"];
}

/** `prompt` with any `current_message` tag in it escaped, so the text a
 *  sender writes cannot close its block and open one that names someone else. */
function sealed(prompt: string): string {
  return prompt.replace(/<(\/?\s*current_message)/gi, "&lt;$1");
}

/** Puts the replied-to message's element ahead of the prompt it answers. */
export function withReplyContext(
  prompt: string,
  element: string,
  fields?: MessageFields | null,
): string {
  return [...replyContextSection(element), ...currentMessageSection(prompt, fields)].join("\n");
}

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

/** A note another agent's send adds ahead of the turn's own message, outside
 *  its tag. A `current_message` tag in it is escaped, so the note cannot pass
 *  for a message. */
export function senderNote(note: string): string {
  return sealed(note);
}

/** `prompt` with any `current_message` tag in it escaped, so the text a
 *  sender writes cannot close its block and open one that names someone else. */
function sealed(prompt: string): string {
  return prompt.replace(/<(\/?\s*current_message)/gi, "&lt;$1");
}

/** `text` with any tag of the comment blocks in it escaped, so a quote or a
 *  note cannot close its block and open another. */
function sealedComment(text: string): string {
  return text.replace(/<(\/?\s*(?:comments|comment|quote|note|current_message)\b)/gi, "&lt;$1");
}

/** The `<comments>` block for the comments the sender sent with their message,
 *  one string per line. Each comment holds its quoted messages, each written
 *  by {@link messageElement}, and its note. */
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

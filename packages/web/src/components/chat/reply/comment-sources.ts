import { REPLY_TO_TEXT_MAX_LENGTH } from "@rome/api-types/chat";
import { appCommentText, blockQuote, quotedText } from "./app-quote";
import type { AppQuoteSource, DraftComment, FileQuoteSource } from "./reply-draft";

/*
 * Comments on text selected beside the chat rather than in its messages
 * (docs/domains/chats.md#comment): on an app's page, or in a file's preview.
 * Each reaches the chat's composer by one workspace event, and goes as part of
 * the message's text, since it quotes no message.
 */

/** The workspace event that carries a comment from beside a chat to its composer. */
export const ASK_ROME_COMMENT_EVENT = "ask-rome:comment";

/** What {@link ASK_ROME_COMMENT_EVENT} carries: the comment to add, from an app or a file. */
export type AskRomeComment = Omit<DraftComment, "id">;

/**
 * `quote` cut to the length a reply's quote keeps, with an ellipsis. Text
 * keeps the indent of its first line, and only blank lines around it go.
 */
export function fileQuoteText(quote: string, code: boolean): string {
  const text = code ? quote.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd() : quote.trim();
  return text.length > REPLY_TO_TEXT_MAX_LENGTH
    ? `${text.slice(0, REPLY_TO_TEXT_MAX_LENGTH - 1)}…`
    : text;
}

/** The file's name and the lines the quote was written on: "plan.md · L18–20". */
export function fileQuoteLabel(file: FileQuoteSource): string {
  const lines = file.lines;
  if (!lines) return file.name;
  const at = lines.end > lines.start ? `L${lines.start}–${lines.end}` : `L${lines.start}`;
  return `${file.name} · ${at}`;
}

/** A fence for `text` as a code block: longer than any run of backticks in it. */
function fence(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return "`".repeat(Math.max(3, longest + 1));
}

/**
 * A comment from a file's preview as Markdown: its quote as a block quote, a
 * code block in it for code, that ends with a link to the file naming the
 * lines, and its note under it.
 */
export function fileCommentText(comment: DraftComment & { file: FileQuoteSource }): string {
  const text = comment.quotes.map((part) => part.quote).join("\n");
  const marks = comment.file.code ? fence(text) : null;
  const quote = blockQuote(marks ? `${marks}\n${text}\n${marks}` : text);
  // The path names a file as it is: a `#` or `?` in a name is the name, not a
  // fragment or a query, and a `%` is not an escape. Anything else stays as it
  // reads, so the agent reads a path such as `/projects/旅行/计划.md` as it is.
  const href = comment.file.path.replace(/[%#?]/g, encodeURIComponent);
  return quotedText(quote, fileQuoteLabel(comment.file), href, comment.note);
}

/**
 * Splits what a send carries: the comments on messages go as comments, and
 * those from beside the chat, an app's page or a file, go ahead of `text`,
 * each as a block quote naming where it came from, with its note.
 */
export function foldSourcedComments(
  text: string,
  comments: DraftComment[],
  omitSources = false,
): { text: string; comments: DraftComment[] } {
  const sourced = comments.flatMap((comment) => {
    if (omitSources && (comment.app || comment.file))
      return [blockQuote(comment.quotes.map((q) => q.quote).join("\n")), comment.note.trim()];
    if (comment.app) return [appCommentText(comment as DraftComment & { app: AppQuoteSource })];
    if (comment.file) return [fileCommentText(comment as DraftComment & { file: FileQuoteSource })];
    return [];
  });
  if (sourced.length === 0) return { text, comments };
  return {
    text: [...sourced, text.trim()].filter(Boolean).join("\n\n"),
    comments: comments.filter((comment) => !comment.app && !comment.file),
  };
}

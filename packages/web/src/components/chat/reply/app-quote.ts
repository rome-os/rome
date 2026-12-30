import { REPLY_TO_TEXT_MAX_LENGTH } from "@rome/api-types/chat";
import type { AppQuoteSource, DraftComment, PictureQuoteSource } from "./reply-draft";

/*
 * Ask Rome on an app's page beside the chat (docs/domains/chats.md#comment).
 * The app's tab is a same-origin frame of the app's full page, so the two talk
 * by message: the page asks whether its tab takes comments, the tab answers,
 * and the page hands over each comment added. A chat not made yet takes none.
 */

/** The page asks its tab whether it takes comments. */
export const APP_ASK_ROME_READY = "rome:ask-rome:ready";
/**
 * The tab answers that it takes comments, or says so once its chat is made.
 * `textOnly` says its chat takes no files, so none on a picture.
 */
export const APP_ASK_ROME_ON = "rome:ask-rome:on";
/** The tab says it takes comments no longer, as when a new chat opens beside it. */
export const APP_ASK_ROME_OFF = "rome:ask-rome:off";
/** The page hands over a comment: `{ quote, note }`, with `picture` for one on a picture. */
export const APP_ASK_ROME_ADD = "rome:ask-rome:add";

/** What the app's tab makes a comment of: the quote, the note, and the page it came from. */
export interface AppQuoteInput {
  quote: string;
  note: string;
  app: AppQuoteSource;
  picture?: PictureQuoteSource;
}

/** `quote` cut to the length a reply's quote keeps, with an ellipsis. */
export function appQuoteText(quote: string): string {
  const text = quote.trim();
  return text.length > REPLY_TO_TEXT_MAX_LENGTH
    ? `${text.slice(0, REPLY_TO_TEXT_MAX_LENGTH - 1)}…`
    : text;
}

/** The comment a quote from an app's page becomes in the draft. */
export function appComment({ quote, note, app, picture }: AppQuoteInput): Omit<DraftComment, "id"> {
  return {
    quotes: [{ messageId: "", author: "guardian", quote: appQuoteText(quote) }],
    note,
    app,
    ...(picture ? { picture } : {}),
  };
}

/** The page's address as the app's tab shows it: `/apps/<appId>/…` for its frame's `/full/apps/<appId>/…`. */
export function appPageOf(location: Pick<Location, "pathname" | "search">): string {
  const path = location.pathname.replace(/^\/full(?=\/apps\/)/, "");
  return `${path}${location.search}`;
}

/** The app's name and, on a page other than its home, the page's route: "Mirror · weekly". */
export function appQuoteLabel(app: AppQuoteSource): string {
  const home = `/apps/${encodeURIComponent(app.appId)}`;
  const path = app.page.split(/[?#]/)[0] ?? "";
  const route = path.startsWith(`${home}/`)
    ? path
        .slice(home.length + 1)
        .split("/")
        .filter(Boolean)
        .map((part) => {
          try {
            return decodeURIComponent(part);
          } catch {
            return part;
          }
        })
        .join("/")
    : "";
  return route ? `${app.name} · ${route}` : app.name;
}

/**
 * A comment from an app's page as Markdown: its quote as a block quote that
 * ends with a link to the page, and its note under it.
 */
export function appCommentText(comment: DraftComment & { app: AppQuoteSource }): string {
  const quote = blockQuote(comment.quotes.map((part) => part.quote).join("\n"));
  const label = appQuoteLabel(comment.app);
  return quotedText(quote, label, comment.app.page, comment.note);
}

/** `text` as a Markdown block quote, a `>` on each line. */
export function blockQuote(text: string): string {
  return text
    .split("\n")
    .map((line) => (line.trim() ? `> ${line}` : ">"))
    .join("\n");
}

/**
 * A comment quoted from beside the chat as Markdown: the block quote `quote`,
 * if any, ending with a link `label` to `href`, and `note` under it.
 */
export function quotedText(
  quote: string | null,
  label: string,
  href: string,
  note: string,
): string {
  const text = label.replace(/[[\]\\]/g, "\\$&");
  const target = href.replace(/[<>\s]/g, (char) => encodeURIComponent(char));
  const source = `> — [${text}](<${target}>)`;
  return [quote ? `${quote}\n${source}` : source, note.trim()].filter(Boolean).join("\n\n");
}

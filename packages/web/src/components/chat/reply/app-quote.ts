import { REPLY_TO_TEXT_MAX_LENGTH } from "@rome/api-types/chat";
import type { AppQuoteSource, DraftComment } from "./reply-draft";

/*
 * Ask Rome on an app's page beside the chat (docs/domains/chats.md#comment).
 * The app's tab is a same-origin frame of the app's full page, so the two talk
 * by message: the page asks whether its tab takes comments, the tab answers,
 * and the page hands over each comment added. A chat not made yet takes none.
 */

/** The page asks its tab whether it takes comments. */
export const APP_ASK_ROME_READY = "rome:ask-rome:ready";
/** The tab answers that it takes comments, or says so once its chat is made. */
export const APP_ASK_ROME_ON = "rome:ask-rome:on";
/** The tab says it takes comments no longer, as when a new chat opens beside it. */
export const APP_ASK_ROME_OFF = "rome:ask-rome:off";
/** The page hands over a comment: `{ quote, note }`. */
export const APP_ASK_ROME_ADD = "rome:ask-rome:add";
/** The workspace event that carries a comment from an app's tab to the chat beside it. */
export const APP_ASK_ROME_EVENT = "ask-rome:app";

/** What {@link APP_ASK_ROME_EVENT} carries. */
export interface AppAskRomeEvent {
  quote: string;
  note: string;
  app: AppQuoteSource;
}

/** `quote` cut to the length a reply's quote keeps, with an ellipsis. */
export function appQuoteText(quote: string): string {
  const text = quote.trim();
  return text.length > REPLY_TO_TEXT_MAX_LENGTH
    ? `${text.slice(0, REPLY_TO_TEXT_MAX_LENGTH - 1)}…`
    : text;
}

/** The comment a quote from an app's page becomes in the draft. */
export function appComment({ quote, note, app }: AppAskRomeEvent): Omit<DraftComment, "id"> {
  return { quotes: [{ messageId: "", author: "guardian", quote: appQuoteText(quote) }], note, app };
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
function appCommentText(comment: DraftComment & { app: AppQuoteSource }): string {
  const quote = comment.quotes
    .map((part) => part.quote)
    .join("\n")
    .split("\n")
    .map((line) => (line.trim() ? `> ${line}` : ">"))
    .join("\n");
  const label = appQuoteLabel(comment.app).replace(/[[\]\\]/g, "\\$&");
  const page = comment.app.page.replace(/[<>\s]/g, (char) => encodeURIComponent(char));
  const source = `> — [${label}](<${page}>)`;
  return [`${quote}\n${source}`, comment.note.trim()].filter(Boolean).join("\n\n");
}

/**
 * Splits what a send carries: the comments on messages go as comments, and
 * the comments from an app's page go ahead of `text`, each as a block quote
 * naming the app and the page, with its note.
 */
export function foldAppComments(
  text: string,
  comments: DraftComment[],
): { text: string; comments: DraftComment[] } {
  const fromApps = comments.filter((comment): comment is DraftComment & { app: AppQuoteSource } =>
    Boolean(comment.app),
  );
  if (fromApps.length === 0) return { text, comments };
  return {
    text: [...fromApps.map(appCommentText), text.trim()].filter(Boolean).join("\n\n"),
    comments: comments.filter((comment) => !comment.app),
  };
}

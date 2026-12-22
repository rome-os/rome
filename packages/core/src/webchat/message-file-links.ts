import {
  fileOfChatLink,
  MARKDOWN_LINK,
  PICTURE_LINE,
  splitUploads,
} from "@rome/api-types/chat-file-links";
import { marked, type Token, type Tokens } from "marked";

/** A file a message links or shows, with its link's label. */
export interface MessageFileLink {
  label: string;
  file: string;
}

/**
 * The files stored message `content` links or shows, in order. The Markdown
 * lexer says what is code, which links nothing. A `pictures` fence shows
 * pictures. `host` is as in {@link fileOfChatLink}.
 */
export function fileLinksIn(content: string, host?: string): MessageFileLink[] {
  const found: MessageFileLink[] = [];
  const add = (label: string, href: string) => {
    const file = fileOfChatLink(href, host);
    if (file) found.push({ label: label.replace(/\\(.)/g, "$1"), file });
  };
  // A link whose href holds a space, which an agent may write against the
  // rule, is plain text to the lexer.
  const addWritten = (text: string) => {
    for (const match of text.matchAll(MARKDOWN_LINK)) {
      add(match[1].replace(/^!?\[|\]$/g, ""), match[2] ?? match[3]);
    }
  };
  for (const text of shownTexts(content)) {
    marked.walkTokens(marked.lexer(text, { gfm: true, breaks: true }), (token: Token) => {
      if (token.type === "link" || token.type === "image") {
        const link = token as Tokens.Link | Tokens.Image;
        add(link.text, link.href);
      } else if (token.type === "code") {
        const code = token as Tokens.Code;
        if (code.lang?.split(/\s/, 1)[0] !== "pictures") return;
        for (const line of code.text.split("\n")) {
          const picture = PICTURE_LINE.exec(line);
          if (picture) add(picture[1], picture[2]);
        }
      } else if (token.type === "text" && !(token as Tokens.Text).tokens) {
        addWritten(token.raw);
      }
    });
  }
  return found;
}

/**
 * The files the server saved for stored message `content` when it was sent,
 * by the upload list it wrote at the end. An asset the message only mentions
 * is not one.
 */
export function uploadsIn(content: string): { name: string; url: string }[] {
  return shownTexts(content).flatMap((text) => splitUploads(text).uploads);
}

/** The Markdown a stored message shows: its text parts and comments' notes, or its raw text. */
function shownTexts(content: string): string[] {
  try {
    const parts: unknown = JSON.parse(content);
    if (Array.isArray(parts)) {
      return parts.flatMap((part: { type?: unknown; content?: unknown; note?: unknown } | null) => {
        const text =
          part?.type === "text" ? part.content : part?.type === "comment" ? part.note : null;
        return typeof text === "string" ? [text] : [];
      });
    }
  } catch {
    // An old message is its text.
  }
  return [content];
}

import { fileOfChatLink, MARKDOWN_LINK } from "@rome/api-types/chat-file-links";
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
        if (/^pictures\b/.test(code.lang ?? "")) addWritten(code.text);
      } else if (token.type === "text" && !(token as Tokens.Text).tokens) {
        addWritten(token.raw);
      }
    });
  }
  return found;
}

/** The Markdown a stored message shows: its text parts, or its raw text. */
function shownTexts(content: string): string[] {
  try {
    const parts: unknown = JSON.parse(content);
    if (Array.isArray(parts)) {
      return parts.flatMap((part: { type?: unknown; content?: unknown } | null) =>
        part?.type === "text" && typeof part.content === "string" ? [part.content] : [],
      );
    }
  } catch {
    // An old message is its text.
  }
  return [content];
}

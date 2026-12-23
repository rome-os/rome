import { fileOfChatLink, PICTURE_LINE, splitUploads } from "@rome/api-types/chat-file-links";
import { describeFile } from "@rome/api-types/file-kinds";
import { marked, type Token, type Tokens } from "marked";

/** A file a message links or shows, with its link's label. */
export interface MessageFileLink {
  label: string;
  file: string;
}

/**
 * The files a stored message links or shows, in order, by the rules the chat
 * draws it with: a person's upload list first comes off, the Markdown lexer
 * says what is a link and what is code, and a `pictures` fence shows its
 * pictures. `host` is as in {@link fileOfChatLink}.
 */
export function fileLinksIn(
  { role, content }: { role: string; content: string },
  host?: string,
): MessageFileLink[] {
  const found: MessageFileLink[] = [];
  const add = (label: string, href: string) => {
    const file = fileOfChatLink(href, host);
    if (file) found.push({ label: label.replace(/\\(.)/g, "$1"), file });
  };
  const visit = (tokens: Token[]) => {
    for (const token of tokens) {
      if (token.type === "link" || token.type === "image") {
        const link = token as Tokens.Link | Tokens.Image;
        if (link.text === link.href && WEB.test(link.href)) {
          // The chat reads an address written bare as it is, ends it at the
          // first of these marks, and draws the rest as text and bare addresses.
          for (const piece of link.href.split(CJK_MARK)) {
            const address = WEB.exec(piece);
            if (address) add("", piece.slice(address.index));
          }
          continue;
        }
        add(decodeReferences(link.text), decodeReferences(link.href));
      }
      if (token.type === "code") pictures(token as Tokens.Code);
      // An image's description shows as text.
      if (token.type !== "image") visit(childrenOf(token));
    }
  };
  const pictures = (code: Tokens.Code) => {
    if (code.lang?.split(/\s/, 1)[0] !== "pictures") return;
    for (const line of code.text.split("\n")) {
      const picture = PICTURE_LINE.exec(line);
      if (!picture) continue;
      const kind = describeFile(picture[2].replace(/[?#].*/, "")).kind;
      // The fence draws no player.
      if (kind !== "video" && kind !== "audio") add(picture[1], picture[2]);
    }
  };
  const read = (markdown: string) => visit(marked.lexer(markdown, { gfm: true, breaks: true }));
  const { texts, notes } = shownTexts(content);
  if (role === "user") {
    const { text, uploads } = splitUploads(texts.join("\n"));
    read(text);
    for (const { name, url } of uploads) found.push({ label: name, file: url });
  } else {
    texts.forEach(read);
  }
  notes.forEach(read);
  return found;
}

const WEB = /https?:\/\//i;
/** The marks `@streamdown/cjk` ends a bare address at. */
const CJK_MARK = /[。．，、？！：；（）【】「」『』〈〉《》]/;

const NAMED_REFERENCES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/**
 * `text` with its character references read, which the lexer leaves as written:
 * the numeric ones, and the names of the characters Markdown and HTML escape.
 */
function decodeReferences(text: string): string {
  return text.replace(
    /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-z]{2,4}));/g,
    (written, decimal?: string, hex?: string, name?: string) => {
      if (name) return NAMED_REFERENCES[name] ?? written;
      const code = decimal ? Number.parseInt(decimal, 10) : Number.parseInt(hex ?? "", 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : written;
    },
  );
}

/** The tokens inside `token`: a table's cells, a list's items, or its own. */
function childrenOf(token: Token): Token[] {
  if (token.type === "table") {
    const table = token as Tokens.Table;
    return [table.header, ...table.rows].flat().flatMap((cell) => cell.tokens);
  }
  if (token.type === "list") return (token as Tokens.List).items;
  return "tokens" in token ? (token.tokens ?? []) : [];
}

/**
 * The files the server saved for a person's stored message `content` when it
 * was sent, by the upload list it wrote at the end of the text. An asset the
 * message or a comment's note only mentions is not one.
 */
export function uploadsIn(content: string): { name: string; url: string }[] {
  return splitUploads(shownTexts(content).texts.join("\n")).uploads;
}

/**
 * The Markdown a stored message shows: its text parts, which a person's bubble
 * joins into one body, and its comments' notes, or its raw text.
 */
function shownTexts(content: string): { texts: string[]; notes: string[] } {
  try {
    const parts: unknown = JSON.parse(content);
    if (Array.isArray(parts)) {
      const of = (type: string, key: "content" | "note") =>
        parts.flatMap((part: { type?: unknown; content?: unknown; note?: unknown } | null) => {
          const text = part?.type === type ? part[key] : null;
          return typeof text === "string" ? [text] : [];
        });
      return { texts: of("text", "content"), notes: of("comment", "note") };
    }
  } catch {
    // An old message is its text.
  }
  return { texts: [content], notes: [] };
}

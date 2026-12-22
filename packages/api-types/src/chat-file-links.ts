// The files a chat message links on the instance, as every reader of the link
// names them: core, which finds them when a chat is shared, and the share page,
// which opens the copies the link carries by them.
// docs/domains/chats.md#share-link

/** A stored file's address, `/api/assets/<id>.<ext>`. */
const ASSET_PATH = /^\/api\/assets\/[0-9a-f]{32}\.[a-z0-9]{1,8}$/;
/** The folders a computer keeps files in, so a path there needs no extension to name one. */
const FILE_ROOT = /^\/(?:home|Users|root|tmp|var|private|Volumes|mnt)\//;
/** Addresses the instance serves that are no file of a chat. */
const PAGE_ROOT = /^\/(?:api|apps|app-assets|share|full|webhooks)(?:\/|$)/;

/** Where the dashboard loads a project's or memory's picture from: `?path=<projects|memory>/…`. */
const FILE_API = /^\/api\/(?:projects|memory)\/asset(?:\/[^?#]*)?\?(?:[^#]*&)?path=([^&#]+)/;

/** `segment` with its escapes read, or as it is when they are none. */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    // A plain `%` in a name an agent wrote unescaped.
    return segment;
  }
}

/**
 * The file `href` names on the instance or on a computer, as one absolute path:
 * a project or memory route (`/projects/…`, `/memory/…`), a stored file
 * (`/api/assets/…`), or a local path. Null for a web page, an app, a dashboard
 * page or anything else. A picture's address names the file it loads. The path is the same however the link was escaped.
 * `host` is the instance's own, whose absolute links are its paths too.
 */
export function fileOfChatLink(href: string | undefined, host?: string): string | null {
  let path = href?.trim() ?? "";
  if (path.startsWith("file://")) path = path.slice("file://".length);
  const origin = /^https?:\/\/([^/?#]*)/i.exec(path);
  if (origin) {
    if (!host || origin[1]?.toLowerCase() !== host.toLowerCase()) return null;
    path = path.slice(origin[0].length);
  }
  const loaded = FILE_API.exec(path);
  if (loaded) path = `/${decodeSegment(loaded[1]).split("/").map(encodeURIComponent).join("/")}`;
  path = path.replace(/[?#].*$/, "").replace(/\/+$/, "");
  if (!path.startsWith("/") || path.startsWith("//")) return null;
  const segments = path.split("/").slice(1).map(decodeSegment);
  if (segments.some((name) => name === "" || name === "." || name === ".." || /[/\\\0]/.test(name)))
    return null;
  const file = `/${segments.join("/")}`;
  if (ASSET_PATH.test(file)) return file;
  if (PAGE_ROOT.test(file)) return null;
  if (/^\/(?:projects|memory)\//.test(file) || FILE_ROOT.test(file)) return file;
  // The dashboard's own pages name no extension.
  return /\.[A-Za-z0-9]{1,8}$/.test(file) ? file : null;
}

/** Whether `file`, from {@link fileOfChatLink}, is a stored file. */
export function isAssetFile(file: string): boolean {
  return ASSET_PATH.test(file);
}

/**
 * A Markdown link: `[label](href)`, `[label](<href>)`, or `[label](href with
 * spaces)` as an agent writes it against the rule, with an optional `"…"`,
 * `'…'` or `(…)` title, an image's `![label](href)` too. A bare href may hold
 * balanced parentheses. Groups: the label with its brackets, the bracketed
 * href, the bare href, the title.
 */
export const MARKDOWN_LINK = new RegExp(
  // The label, then `(` and any blanks.
  String.raw`(!?\[(?:\\.|[^\]\\])*\])\([ \t]*` +
    // A bracketed href, or a bare one that starts and ends with a non-blank,
    // so no run of blanks can be split between its parts.
    String.raw`(?:<([^>\n]+)>|((?:[^()\s]|\([^()\n]*\))(?:(?:[^()\n]|\([^()\n]*\))*?(?:[^()\s]|\([^()\n]*\)))?))` +
    // A title, whose quotes or parentheses may hold escaped ones.
    String.raw`([ \t]+(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\((?:\\.|[^()\\\n])*\)))?[ \t]*\)`,
  "g",
);

/** Every Markdown link and picture in `markdown`: its label and where it points. */
function markdownLinksIn(markdown: string): { label: string; href: string }[] {
  return [...markdown.matchAll(MARKDOWN_LINK)].map((match) => ({
    label: match[1].replace(/^!?\[|\]$/g, "").replace(/\\(.)/g, "$1"),
    href: match[2] ?? match[3],
  }));
}

/** A fenced block, whose text shows as code. A `pictures` fence shows pictures. */
const CODE_FENCE =
  /^([ \t]*)(`{3,}|~{3,})(?![ \t]*pictures\b)[^\n]*\n(?:[\s\S]*?\n)?[ \t]*\2[`~]*[ \t]*$/gm;

/** The Markdown a stored message shows: its text parts, or its raw text, without code. */
function shownText(content: string): string {
  let text = content;
  try {
    const parts: unknown = JSON.parse(content);
    if (Array.isArray(parts)) {
      text = parts
        .map((part: { type?: unknown; content?: unknown } | null) =>
          part?.type === "text" && typeof part.content === "string" ? part.content : "",
        )
        .join("\n\n");
    }
  } catch {
    // An old message is its text.
  }
  return text.replace(CODE_FENCE, "").replace(/(?<!`)`[^`\n]+`(?!`)/g, "code");
}

/**
 * The files stored message `content` links or shows, in order, each with its
 * link's label. `host` is as in {@link fileOfChatLink}.
 */
export function fileLinksIn(content: string, host?: string): { label: string; file: string }[] {
  return markdownLinksIn(shownText(content)).flatMap(({ label, href }) => {
    const file = fileOfChatLink(href, host);
    return file ? [{ label, file }] : [];
  });
}

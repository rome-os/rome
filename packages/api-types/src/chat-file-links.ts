// The files a chat message links on the instance, as every reader of the link
// names them: core, which finds them when a chat is shared, and the share page,
// which looks a link's copy up by them. A link made earlier keeps the names it
// was made with, so a name read here must not change its form.
// docs/domains/chats.md#share-link

/** A stored file's address, `/api/assets/<id>.<ext>`. */
const ASSET_PATH = /^\/api\/assets\/[0-9a-f]{32}\.[a-z0-9]{1,8}$/;
/** The folders a computer keeps files in, so a path there needs no extension to name one. */
const FILE_ROOT = /^\/(?:home|Users|root|tmp|var|private|Volumes|mnt)\//;
/** Addresses the instance serves that are no file of a chat. */
const PAGE_ROOT = /^\/(?:api|apps|app-assets|share|full|webhooks)(?:\/|$)/;

/** Where the dashboard loads a project's or memory's picture from: `?path=<projects|memory>/…`. */
const FILE_API = /^\/api\/(?:projects|memory)\/asset(?:\/[^?#]*)?\?([^#]*)/;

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
 * page or anything else, a `file:` link too, which the chat blocks. A
 * picture's address names the file it loads. The path is the same however the
 * link was escaped.
 * `host` is the instance's own, whose absolute links are its paths too.
 */
export function fileOfChatLink(href: string | undefined, host?: string): string | null {
  let path = href?.trim() ?? "";
  const origin = /^https?:\/\/([^/?#]*)/i.exec(path);
  if (origin) {
    if (!host || origin[1]?.toLowerCase() !== host.toLowerCase()) return null;
    path = path.slice(origin[0].length);
  }
  const query = FILE_API.exec(path)?.[1];
  const loaded = query === undefined ? null : new URLSearchParams(query).get("path");
  if (loaded) path = `/${loaded.split("/").map(encodeURIComponent).join("/")}`;
  const cut = path.search(/[?#]/);
  let end = cut === -1 ? path.length : cut;
  while (end > 0 && path[end - 1] === "/") end--;
  path = path.slice(0, end);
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

/**
 * One line of a `pictures` fence: a Markdown image, then its note, which is
 * plain text. This is the image grammar of the iOS parser
 * (`MarkdownParser.imagePattern`), so every reader reads a line alike. The label
 * may hold backslash escapes (`\[1\]`). The address may hold one level of
 * balanced parentheses (`Mount_Fuji_(Japan).jpg`). Groups: the label, the
 * address, the note.
 */
export const PICTURE_LINE =
  /^\s*!\[((?:[^\]\\]|\\.)*)\]\(\s*<?((?:[^()\s<>]|\([^()\s]*\))+)>?(?:\s+"[^"]*")?\s*\)(.*)$/;

const UPLOAD_LINE = /^- File \d+: \[(.*)\]\(<(\/api\/assets\/[0-9a-f]{32}\.[a-z0-9]{1,8})>\)$/;

/** A command alone before the list, `/plan - File 1: …`: what is sent has no text to break after. */
const COMMAND_BEFORE_UPLOADS = /^(\/\S+) (?=- File 1: \[)/;

/**
 * Splits the lines the server appends for uploaded files, `- File 1:
 * [image.png](</api/assets/<id>.png>)`, off the end of a message, each with the
 * name it was uploaded with. Only that list counts: it sits at the very end,
 * after a blank line (or nothing), and every line of it links the asset store.
 * Older messages that link under `/projects/` stay text.
 */
export function splitUploads(text: string): {
  text: string;
  uploads: { name: string; url: string }[];
} {
  const lines = text.replace(COMMAND_BEFORE_UPLOADS, "$1\n\n").split("\n");
  const uploads: { name: string; url: string }[] = [];
  while (lines.length > 0) {
    const match = UPLOAD_LINE.exec(lines.at(-1) ?? "");
    if (!match) break;
    uploads.unshift({ name: match[1].replace(/\\(.)/g, "$1"), url: match[2] });
    lines.pop();
  }
  const before = lines.at(-1);
  if (uploads.length === 0 || (before !== undefined && before.trim() !== "")) {
    return { text, uploads: [] };
  }
  return { text: lines.join("\n").trim(), uploads };
}

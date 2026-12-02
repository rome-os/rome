import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { SendRefused } from "@rome-os/app-runtime";
import { marked, type Token } from "marked";
import { getAssetsDir } from "../paths.js";

// The name `GET /api/assets/:name` serves: what the asset store gives a copy.
const STORED_NAME = /^[0-9a-f]{32}\.[a-z0-9]{1,8}$/;
const ASSET_PATH = "/api/assets/";

// One line of a `pictures` block: a Markdown image, then its note. The image
// grammar of the clients' picture parsers (web `lib/picture-set.ts`, iOS
// `MarkdownParser.imagePattern`), so a line they show is a line checked here.
const PICTURE_LINE =
  /^\s*!\[(?:[^\]\\]|\\.)*\]\(\s*<?((?:[^()\s<>]|\([^()\s]*\))+)>?(?:\s+"[^"]*")?\s*\)/;

/**
 * The relative `/api/assets/…` addresses that the links and images of
 * Markdown `text` name and that open no stored file: a name the asset store
 * never gives, or a file that is not there. Only `core:show_file` and chat
 * uploads make these addresses, so any other one shows a broken picture.
 * Code, other than a `pictures` block, shows its text as written, so an
 * address in it is not checked.
 */
export async function brokenAssetLinks(
  text: string,
  assetsDir: string = getAssetsDir(),
): Promise<string[]> {
  const names = new Set<string>();
  collect(marked.lexer(text), names);
  const broken: string[] = [];
  for (const name of names) {
    if (STORED_NAME.test(name) && (await isFile(join(assetsDir, name)))) continue;
    broken.push(`${ASSET_PATH}${name}`);
  }
  return broken;
}

/** Adds to `names` the asset name of each link and image in `tokens`. */
function collect(tokens: Token[], names: Set<string>): void {
  marked.walkTokens(tokens, (token) => {
    if (token.type === "code" && token.lang?.trim().split(/\s+/, 1)[0] === "pictures") {
      for (const line of token.text.split(/\r?\n/)) {
        const address = PICTURE_LINE.exec(line)?.[1];
        if (address) add(address, names);
      }
    } else if (token.type === "image" || token.type === "link") {
      add(token.href, names);
    }
  });
}

/** Adds the asset name of `address` to `names` when it is a relative asset address. */
function add(address: string, names: Set<string>): void {
  if (!address.startsWith(ASSET_PATH)) return;
  names.add(address.slice(ASSET_PATH.length).split(/[?#]/, 1)[0] ?? "");
}

/**
 * Refuses an app's send whose text links an asset address that opens no
 * file, as `say` refuses one. An app's send is an action call, so the error
 * reaches the agent that made it. A reply the host saves itself is never
 * refused: no one would hear why, and the whole reply would be lost.
 */
export async function refuseBrokenAssetLinks(
  message: { text?: string; parts?: readonly { type: string; content?: unknown }[] },
  assetsDir: string = getAssetsDir(),
): Promise<void> {
  const written = [
    message.text ?? "",
    ...(message.parts ?? []).map((part) =>
      part.type === "text" && typeof part.content === "string" ? part.content : "",
    ),
  ];
  const broken = await brokenAssetLinks(written.join("\n\n"), assetsDir);
  if (broken.length > 0) throw new SendRefused("part_unsupported", brokenAssetLinksMessage(broken));
}

/** The error a message with broken asset links gets, telling the agent how to fix it. */
export function brokenAssetLinksMessage(links: string[]): string {
  return (
    `Not sent: ${links.join(", ")} ${links.length === 1 ? "opens" : "open"} no file. ` +
    "Only core:show_file makes /api/assets/ addresses: call it with the file's absolute local path " +
    "and use the markdown it returns. Copy a file from a device here with `rome-node cp` first."
  );
}

async function isFile(path: string): Promise<boolean> {
  try {
    // lstat, as the route does: a link planted in the store is not served.
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}

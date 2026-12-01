import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { marked, type Token } from "marked";
import { getAssetsDir } from "../paths.js";

// The name `GET /api/assets/:name` serves: what the asset store gives a copy.
const STORED_NAME = /^[0-9a-f]{32}\.[a-z0-9]{1,8}$/;
const ASSET_PATH = "/api/assets/";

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
      // A pictures block is one `![title](address) note` line per picture.
      collect(marked.lexer(token.text), names);
    } else if (
      (token.type === "image" || token.type === "link") &&
      token.href.startsWith(ASSET_PATH)
    ) {
      names.add(token.href.slice(ASSET_PATH.length).split(/[?#]/, 1)[0] ?? "");
    }
  });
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

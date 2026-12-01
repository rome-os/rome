import { lstat } from "node:fs/promises";
import { join } from "node:path";

// Core's check for the `say` tool (packages/core/src/assets/asset-links.ts),
// copied because an app cannot import core. Keep the two in step.

// The name `GET /api/assets/:name` serves: what the asset store gives a copy.
const STORED_NAME = /^[0-9a-f]{32}\.[a-z0-9]{1,8}$/;

// A Markdown link or image whose address is a relative `/api/assets/…` URL.
const ASSET_LINK = /\]\(\s*<?\/api\/assets\/([^\s)>?#]+)/g;

// Fenced code, other than a `pictures` block, and one-line inline code show
// their text as written, so an address in them opens nothing.
const CODE_FENCE = /^ {0,3}(`{3,}|~{3,})([^\n]*)\n[\s\S]*?(?:^ {0,3}\1[^\n]*$|(?![\s\S]))/gm;
const CODE_SPAN = /(`+)[^`\n]+?\1/g;

/**
 * The relative `/api/assets/…` addresses that the links and images of
 * Markdown `text` name and that open no file in `assetsDir`.
 */
export async function brokenAssetLinks(text: string, assetsDir: string): Promise<string[]> {
  const prose = text
    .replace(CODE_FENCE, (block, _fence, info: string) =>
      info.trim().split(/\s+/, 1)[0] === "pictures" ? block : "",
    )
    .replace(CODE_SPAN, "");
  const names = new Set(Array.from(prose.matchAll(ASSET_LINK), (match) => match[1] ?? ""));
  const broken: string[] = [];
  for (const name of names) {
    if (STORED_NAME.test(name) && (await isFile(join(assetsDir, name)))) continue;
    broken.push(`/api/assets/${name}`);
  }
  return broken;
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
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}

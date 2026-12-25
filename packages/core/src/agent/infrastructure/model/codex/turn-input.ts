import { promises as fs } from "node:fs";
import type { UserInput } from "./app-server-protocol.js";
import { resizeAssetImage } from "../../../../assets/thumbnails.js";
import { sniffImageMimeType } from "../../../../lib/image-mime.js";

/** Input images ride the JSON-RPC turn request inline as data URLs — keep them bounded. */
export const MAX_INPUT_IMAGE_BYTES = 10 * 1024 * 1024;

/**
 * An image larger than this is sent shrunk. Codex keeps every image in the
 * thread and sends them all with each request, and Rome credits refuse a
 * request over 8 MiB, so a few full-size photos would stop the chat.
 */
export const SHRINK_IMAGE_ABOVE_BYTES = 512 * 1024;

/** The longest side of a shrunk image. The model fits images into 2048 px itself. */
const SHRUNK_IMAGE_SIDE = 2048;

/**
 * Builds the `turn/start` input items: the turn text plus one image item per
 * attached local image, inlined as a data URL (self-contained — no dependence
 * on what the app-server process can read from disk). An unreadable, empty,
 * oversized, or non-image attachment throws instead of being dropped: a turn
 * that asked to edit N images must never silently run with fewer.
 */
export async function buildTurnInput(text: string, imagePaths: string[]): Promise<UserInput[]> {
  const items: UserInput[] = [{ type: "text", text, text_elements: [] }];
  for (const path of imagePaths) {
    items.push({ type: "image", url: await readImageAsDataUrl(path) });
  }
  return items;
}

async function readImageAsDataUrl(path: string): Promise<string> {
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(path);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`input image is not readable: ${path} (${detail})`);
  }
  if (bytes.byteLength === 0) {
    throw new Error(`input image is empty: ${path}`);
  }
  if (bytes.byteLength > MAX_INPUT_IMAGE_BYTES) {
    throw new Error(
      `input image exceeds ${Math.floor(MAX_INPUT_IMAGE_BYTES / (1024 * 1024))}MB: ${path}`,
    );
  }
  const mimeType = sniffImageMimeType(bytes);
  if (!mimeType) {
    throw new Error(
      `input image is not a supported raster image (png/jpeg/gif/webp/avif): ${path}`,
    );
  }
  if (bytes.byteLength > SHRINK_IMAGE_ABOVE_BYTES) {
    // An animation, or an image sharp cannot read, goes as it is.
    const shrunk = await resizeAssetImage(bytes, SHRUNK_IMAGE_SIDE);
    if (shrunk && shrunk.byteLength < bytes.byteLength) {
      return `data:image/webp;base64,${shrunk.toString("base64")}`;
    }
  }
  return `data:${mimeType};base64,${bytes.toString("base64")}`;
}

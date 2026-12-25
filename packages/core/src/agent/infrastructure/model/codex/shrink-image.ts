import { createHash } from "node:crypto";
import { resizeAssetImage } from "../../../../assets/thumbnails.js";
import { createLogger } from "../../../../logger.js";

const log = createLogger("codex-images");

/**
 * An image larger than this is sent shrunk. Codex keeps every image in the
 * thread and sends them all with each request, and Rome credits refuse a
 * request past their size limit, so a few full-size pictures would stop the
 * chat.
 */
export const SHRINK_IMAGE_ABOVE_BYTES = 512 * 1024;

/** The longest side of a shrunk image. The model fits images into 2048 px itself. */
const SHRUNK_IMAGE_SIDE = 2048;

/**
 * `bytes` as a WebP data URL no larger than 2048 px on a side, or null when
 * the image is small enough, cannot be decoded, is animated, or would not get
 * smaller.
 */
export async function shrinkImage(bytes: Buffer): Promise<string | null> {
  if (bytes.byteLength <= SHRINK_IMAGE_ABOVE_BYTES) return null;
  const shrunk = await resizeAssetImage(bytes, SHRUNK_IMAGE_SIDE);
  if (!shrunk || shrunk.byteLength >= bytes.byteLength) return null;
  return `data:image/webp;base64,${shrunk.toString("base64")}`;
}

const DATA_URL_RE = /^data:image\/[a-z0-9.+-]+;base64,/i;
/** A data URL this long holds more than `SHRINK_IMAGE_ABOVE_BYTES` of image. */
const SHRINK_DATA_URL_ABOVE_CHARS = Math.ceil((SHRINK_IMAGE_ABOVE_BYTES * 4) / 3);
/** Images shrunk lately, by a hash of their data URL. Each request repeats the thread's images. */
const MAX_REMEMBERED = 32;
const remembered = new Map<string, Promise<string | null>>();

function rememberedShrink(dataUrl: string): Promise<string | null> {
  const key = createHash("sha256").update(dataUrl).digest("base64url");
  const known = remembered.get(key);
  if (known) {
    // Refresh its place, so the images the chat still sends stay.
    remembered.delete(key);
    remembered.set(key, known);
    return known;
  }
  const bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
  const shrinking = shrinkImage(bytes).then((shrunk) => {
    if (shrunk) {
      log.info("shrank an image in a Rome credits request", {
        fromBytes: bytes.byteLength,
        toBytes: Math.floor((shrunk.length * 3) / 4),
      });
    }
    return shrunk;
  });
  remembered.set(key, shrinking);
  while (remembered.size > MAX_REMEMBERED) {
    remembered.delete(remembered.keys().next().value as string);
  }
  return shrinking;
}

/** Every `input_image` in a Responses request body whose data URL is large enough to shrink. */
function largeInputImages(value: unknown, found: Array<{ image_url: string }>, depth = 0): void {
  if (!value || typeof value !== "object" || depth > 8) return;
  if (Array.isArray(value)) {
    for (const item of value) largeInputImages(item, found, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  const url = record.image_url;
  if (
    record.type === "input_image" &&
    typeof url === "string" &&
    url.length > SHRINK_DATA_URL_ABOVE_CHARS &&
    DATA_URL_RE.test(url)
  ) {
    found.push(record as { image_url: string });
    return;
  }
  for (const child of Object.values(record)) largeInputImages(child, found, depth + 1);
}

/**
 * A Responses request body with each large inline image shrunk, or null when
 * it holds none to shrink or is not JSON. This catches every image the thread
 * carries, including the ones Codex's own tools return at full size.
 */
export async function shrinkRequestImages(body: ArrayBuffer): Promise<string | null> {
  if (body.byteLength <= SHRINK_DATA_URL_ABOVE_CHARS) return null;
  if (!Buffer.from(body).includes('"input_image"')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return null;
  }
  const images: Array<{ image_url: string }> = [];
  largeInputImages(parsed, images);
  const shrunk = await Promise.all(images.map((image) => rememberedShrink(image.image_url)));
  let changed = false;
  shrunk.forEach((url, index) => {
    if (!url) return;
    images[index].image_url = url;
    changed = true;
  });
  return changed ? JSON.stringify(parsed) : null;
}

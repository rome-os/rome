import { createHash } from "node:crypto";
import { createLogger } from "../../../../logger.js";

const log = createLogger("codex-images");

/**
 * An image larger than this is sent re-encoded. Codex keeps every image in
 * the thread and sends them all with each request, and Rome credits refuse a
 * request past their size limit, so a few full-size pictures would stop the
 * chat.
 */
export const SHRINK_IMAGE_ABOVE_BYTES = 512 * 1024;

/**
 * Codex's own budget for an image it sends at original detail (0.177.4,
 * `unified_image_budget`): at most 6000 px on a side and 10,000 patches of
 * 32 px. Fitting into it leaves the model the detail Codex chose.
 */
const MAX_SIDE = 6000;
const PATCH_SIDE = 32;
const MAX_PATCHES = 10_000;
const MAX_INPUT_PIXELS = 64_000_000;
const WEBP_QUALITY = 80;

function patches(width: number, height: number): number {
  return Math.ceil(width / PATCH_SIDE) * Math.ceil(height / PATCH_SIDE);
}

/** The largest size within Codex's image budget, keeping the aspect ratio and never enlarging. */
export function fitImageBudget(width: number, height: number): { width: number; height: number } {
  let scale = Math.min(
    1,
    MAX_SIDE / Math.max(width, height),
    Math.sqrt((MAX_PATCHES * PATCH_SIDE * PATCH_SIDE) / (width * height)),
  );
  const at = (s: number) => ({
    width: Math.max(1, Math.floor(width * s)),
    height: Math.max(1, Math.floor(height * s)),
  });
  let size = at(scale);
  while (patches(size.width, size.height) > MAX_PATCHES) {
    scale *= 0.99;
    size = at(scale);
  }
  return size;
}

/**
 * Conversions that may run at once. sharp works on libuv's shared pool, so
 * more would hold up core's file and DNS work while a thread's images shrink.
 */
const MAX_CONVERSIONS = 2;
let conversions = 0;
const waiting: Array<() => void> = [];

async function takeConversionSlot(): Promise<void> {
  if (conversions < MAX_CONVERSIONS) {
    conversions += 1;
    return;
  }
  // The slot passes straight from the conversion that ends.
  await new Promise<void>((resolve) => waiting.push(resolve));
}

/** Conversions running and waiting for a slot. */
export function conversionQueue(): { running: number; waiting: number } {
  return { running: conversions, waiting: waiting.length };
}

function releaseConversionSlot(): void {
  const next = waiting.shift();
  if (next) next();
  else conversions -= 1;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Whether `bytes` is an animated PNG: an `acTL` chunk before the first `IDAT`. */
function isAnimatedPng(bytes: Buffer): boolean {
  if (bytes.byteLength < 8 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  let offset = 8;
  while (offset + 8 <= bytes.byteLength) {
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (type === "acTL") return true;
    if (type === "IDAT") return false;
    offset += 12 + bytes.readUInt32BE(offset);
  }
  return false;
}

/**
 * `bytes` as a WebP data URL within Codex's image budget, or null when the
 * image is small enough, animated, cannot be decoded, or would not get
 * smaller. `sharp` loads on first use, so a missing native binary only turns
 * shrinking off.
 */
export async function shrinkImage(bytes: Buffer): Promise<string | null> {
  if (bytes.byteLength <= SHRINK_IMAGE_ABOVE_BYTES || isAnimatedPng(bytes)) return null;
  await takeConversionSlot();
  try {
    const { default: sharp } = await import("sharp");
    const image = sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS });
    const { width, height, pages, orientation, format } = await image.metadata();
    if ((pages ?? 1) > 1 || !width || !height) return null;
    // EXIF orientations 5 to 8 turn the picture a quarter.
    const turned = (orientation ?? 1) >= 5;
    const fit = fitImageBudget(turned ? height : width, turned ? width : height);
    // A compaction hands back the WebP this made, and encoding it again would
    // only lose detail.
    if (format === "webp" && fit.width === (turned ? height : width)) return null;
    const shrunk = await image
      .rotate()
      .resize({ ...fit, fit: "inside", withoutEnlargement: true })
      .webp({ quality: WEBP_QUALITY })
      .toBuffer();
    if (shrunk.byteLength >= bytes.byteLength) return null;
    return `data:image/webp;base64,${shrunk.toString("base64")}`;
  } catch (error) {
    log.warn("could not shrink an image", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  } finally {
    releaseConversionSlot();
  }
}

const DATA_URL_RE = /^data:image\/[a-z0-9.+-]+;base64,/i;
/** A data URL this long holds more than `SHRINK_IMAGE_ABOVE_BYTES` of image. */
const SHRINK_DATA_URL_ABOVE_CHARS = Math.ceil((SHRINK_IMAGE_ABOVE_BYTES * 4) / 3);

/**
 * Images shrunk lately, by a hash of their data URL, so the requests of one
 * thread, which repeat its images, shrink each one once. Bounded by the
 * characters it holds, and trimmed only between requests, so one request's
 * images never evict each other.
 */
const MAX_REMEMBERED_CHARS = 128 * 1024 * 1024;
/** What remembering an image that stays as sent costs. */
const UNCHANGED_CHARS = 64;
const remembered = new Map<string, { shrinking: Promise<string | null>; chars: number }>();
let rememberedChars = 0;
let shrinks = 0;

/** How many images were shrunk rather than found remembered, since Rome started. */
export function imagesShrunk(): number {
  return shrinks;
}

function rememberedShrink(dataUrl: string): Promise<string | null> {
  const key = createHash("sha256").update(dataUrl).digest("base64url");
  const known = remembered.get(key);
  if (known) {
    // Refresh its place, so the images the chat still sends stay.
    remembered.delete(key);
    remembered.set(key, known);
    return known.shrinking;
  }
  shrinks += 1;
  const bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
  const entry = { shrinking: shrinkImage(bytes), chars: 0 };
  remembered.set(key, entry);
  // Registered before the request awaits it, so the size is known by the trim.
  void entry.shrinking.then((shrunk) => {
    entry.chars = shrunk ? shrunk.length : UNCHANGED_CHARS;
    // Another request's trim may have dropped it while it was pending.
    if (remembered.get(key) === entry) rememberedChars += entry.chars;
    if (shrunk) {
      log.info("shrank an image in a Rome credits request", {
        fromBytes: bytes.byteLength,
        toBytes: Math.floor((shrunk.length * 3) / 4),
      });
    }
  });
  return entry.shrinking;
}

function trimRemembered(): void {
  for (const [key, entry] of remembered) {
    if (rememberedChars <= MAX_REMEMBERED_CHARS) return;
    // Still pending for another request, which trims again once it settles.
    if (entry.chars === 0) continue;
    remembered.delete(key);
    rememberedChars -= entry.chars;
  }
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
 * A Responses request body with each large inline image re-encoded as WebP
 * within Codex's image budget, or null when it holds none to shrink or is not
 * JSON. This catches every image the thread carries, including the ones
 * Codex's own tools return at full size.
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
  trimRemembered();
  let changed = false;
  shrunk.forEach((url, index) => {
    if (!url) return;
    images[index].image_url = url;
    changed = true;
  });
  return changed ? JSON.stringify(parsed) : null;
}

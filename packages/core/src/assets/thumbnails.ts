import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createLogger } from "../logger.js";
import { getImageThumbnailCacheDir } from "../paths.js";

const log = createLogger("image-thumbnails");

const MAX_RESIZE_INPUT_PIXELS = 64_000_000;

/**
 * The picture at `input`, a path or its bytes, as a WebP no wider or taller
 * than `width`, or null when it cannot be decoded, or is animated and
 * `firstFrame` is not set: with it, an animation gives its first frame.
 * `sharp` loads on first use, so a missing native binary only turns resizing off.
 */
export async function resizeAssetImage(
  input: string | Buffer,
  width: number,
  { firstFrame = false }: { firstFrame?: boolean } = {},
): Promise<Buffer | null> {
  try {
    const { default: sharp } = await import("sharp");
    const image = sharp(input, {
      limitInputPixels: MAX_RESIZE_INPUT_PIXELS,
      ...(firstFrame ? { pages: 1 } : {}),
    });
    if (!firstFrame) {
      const { pages } = await image.metadata();
      if ((pages ?? 1) > 1) return null;
    }
    return await image
      .rotate()
      .resize({ width, height: width, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer();
  } catch (error) {
    log.warn("could not shrink a picture", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * What a thumbnail is made as. Raise it when that changes, such as the
 * format or the quality: every key changes with it, so no client keeps an
 * old one under its ETag. 1 was the thumbnails made before keys carried it.
 */
export const IMAGE_THUMBNAIL_VERSION = 2;

/** The pictures a thumbnail is made of; an animation gives its first frame. */
export const THUMBNAIL_IMAGE_TYPES: ReadonlySet<string> = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

/** A picture to make a thumbnail of. */
export interface ThumbnailSource {
  /**
   * What names this picture and no other, and changes when its bytes do: an
   * asset's id, or a file's {@link fileIdentity}.
   */
  identity: string;
  size: number;
  mimeType: string;
  /** The picture's bytes, read from what was checked. */
  read: () => Promise<Buffer>;
}

/** A file's identity as a thumbnail source: its real path, change time and size. */
export function fileIdentity(file: { path: string; mtimeMs: number; size: number }): string {
  return `file\0${file.path}\0${Math.trunc(file.mtimeMs)}\0${file.size}`;
}

export interface ImageThumbnailsOptions {
  /** The cache folder; the profile's by default. */
  dir?: string;
  /** The most the folder holds, in bytes; the oldest go past it. */
  maxBytes?: number;
  /** How many pictures are shrunk at once; the rest wait. */
  concurrency?: number;
  /** The largest picture shrunk, in bytes; a larger one has no thumbnail. */
  maxInputBytes?: number;
  /** Shrinks a picture: test seam. */
  resize?: typeof resizeAssetImage;
  now?: () => number;
}

/** How long a picture that could not be shrunk is not tried again. */
const FAILED_FOR_MS = 10 * 60_000;
const MAX_FAILED = 1000;
/** Thumbnails written between checks of the folder's size. */
const TRIM_EVERY = 50;

/**
 * Small WebPs of the instance's pictures, made once per picture, width and
 * {@link IMAGE_THUMBNAIL_VERSION} and kept on disk under a key taken from the
 * three, which is also their ETag. At most `concurrency` are made at once,
 * and asks for one being made wait on it. A picture that changes gets a new
 * key; once the folder outgrows `maxBytes`, the thumbnails used longest ago
 * go first.
 */
export class ImageThumbnails {
  private readonly maxBytes: number;
  private readonly concurrency: number;
  private readonly maxInputBytes: number;
  private readonly resize: typeof resizeAssetImage;
  private readonly now: () => number;
  /** The thumbnails being made, so a second ask waits on the first. */
  private making = new Map<string, Promise<Buffer | null>>();
  /** Pictures that could not be shrunk, until when they are not tried again. */
  private failed = new Map<string, number>();
  private running = 0;
  private waiting: (() => void)[] = [];
  private writes = 0;

  constructor(private options: ImageThumbnailsOptions = {}) {
    this.maxBytes = options.maxBytes ?? 200 * 1024 * 1024;
    this.concurrency = options.concurrency ?? 2;
    this.maxInputBytes = options.maxInputBytes ?? 64 * 1024 * 1024;
    this.resize = options.resize ?? resizeAssetImage;
    this.now = options.now ?? Date.now;
  }

  private get dir(): string {
    return this.options.dir ?? getImageThumbnailCacheDir();
  }

  /** The thumbnail's name in the cache, and its ETag. */
  keyOf(source: Pick<ThumbnailSource, "identity">, width: number): string {
    return createHash("sha256")
      .update(`${source.identity}\0w${width}\0v${IMAGE_THUMBNAIL_VERSION}`)
      .digest("hex")
      .slice(0, 40);
  }

  /**
   * The thumbnail of `source` no wider or taller than `width`, from the cache
   * or made now; null when the picture cannot be shrunk.
   */
  async bytes(source: ThumbnailSource, width: number): Promise<Buffer | null> {
    const key = this.keyOf(source, width);
    const file = join(this.dir, `${key}.webp`);
    try {
      const kept = await readFile(file);
      // Used now: the trim, oldest first, keeps it longest.
      const at = new Date(this.now());
      void utimes(file, at, at).catch(() => {});
      return kept;
    } catch {
      // Not made yet.
    }
    const failedUntil = this.failed.get(key);
    if (failedUntil !== undefined && failedUntil > this.now()) return null;
    if (source.size > this.maxInputBytes) return null;
    let made = this.making.get(key);
    if (!made) {
      made = this.make(key, file, source, width).finally(() => this.making.delete(key));
      this.making.set(key, made);
    }
    return made;
  }

  private async make(
    key: string,
    file: string,
    source: ThumbnailSource,
    width: number,
  ): Promise<Buffer | null> {
    await this.slot();
    try {
      // A thumbnail is a still: an animation, GIF or WebP, gives its first frame.
      const resized = await this.resize(await source.read(), width, { firstFrame: true });
      if (!resized) {
        this.fail(key);
        return null;
      }
      await this.keep(file, resized);
      return resized;
    } catch (error) {
      log.warn("could not make a thumbnail", {
        error: error instanceof Error ? error.message : String(error),
      });
      this.fail(key);
      return null;
    } finally {
      this.release();
    }
  }

  /** Writes a thumbnail whole under its name: a reader never sees half of one. */
  private async keep(file: string, bytes: Buffer): Promise<void> {
    try {
      await mkdir(this.dir, { recursive: true });
      const part = `${file}.${randomUUID()}.part`;
      await writeFile(part, bytes, { mode: 0o600 });
      await rename(part, file);
    } catch (error) {
      // Served all the same, and made again next time.
      log.warn("could not keep a thumbnail", {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    this.writes += 1;
    // Off the request, and out of the slot it holds.
    if (this.writes % TRIM_EVERY === 0) void this.trim();
  }

  /** Removes the thumbnails used longest ago until the folder holds at most `maxBytes`. */
  async trim(): Promise<void> {
    try {
      const names = (await readdir(this.dir)).filter((name) => name.endsWith(".webp"));
      const files = await Promise.all(
        names.map(async (name) => {
          const path = join(this.dir, name);
          try {
            const info = await stat(path);
            return { path, size: info.size, mtimeMs: info.mtimeMs };
          } catch {
            return null;
          }
        }),
      );
      const kept = files.filter((entry) => entry !== null).sort((a, b) => a.mtimeMs - b.mtimeMs);
      let total = kept.reduce((sum, entry) => sum + entry.size, 0);
      for (const entry of kept) {
        if (total <= this.maxBytes) break;
        await rm(entry.path, { force: true });
        total -= entry.size;
      }
    } catch (error) {
      log.warn("could not trim the thumbnails", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private fail(key: string): void {
    this.failed.set(key, this.now() + FAILED_FOR_MS);
    if (this.failed.size > MAX_FAILED) {
      const oldest = this.failed.keys().next().value;
      if (oldest !== undefined) this.failed.delete(oldest);
    }
  }

  private async slot(): Promise<void> {
    if (this.running < this.concurrency) {
      this.running += 1;
      return;
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.running -= 1;
  }
}

/**
 * The instance's thumbnail maker. Every route that serves a thumbnail shares
 * it, so they share its limit on pictures shrunk at once and its record of
 * the pictures that could not be.
 */
export const imageThumbnails = new ImageThumbnails();

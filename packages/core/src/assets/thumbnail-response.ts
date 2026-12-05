import { imageThumbnailWidthOf, type ImageThumbnailWidth } from "@rome/api-types/image-thumbnails";
import { type ImageThumbnails, THUMBNAIL_IMAGE_TYPES, type ThumbnailSource } from "./thumbnails.js";

/**
 * The widths that get the original when no smaller still stands in for it:
 * 900, which older apps show whatever comes back at, and 2048, which the
 * viewer shows in place of a large original.
 */
const ORIGINAL_FALLBACK_WIDTHS: ReadonlySet<ImageThumbnailWidth> = new Set([900, 2048]);
/** The width the viewer asks for, where an animation must still play. */
const VIEWER_WIDTH: ImageThumbnailWidth = 2048;
const ANIMATED_TYPES: ReadonlySet<string> = new Set(["image/gif", "image/webp"]);

/**
 * The thumbnail width `query` asks of a picture of `mimeType`, or null when
 * the request is for the original: no `w`, a width not offered, or a type no
 * thumbnail is made of (an SVG, say).
 */
export function thumbnailWidthFor(
  query: string | undefined,
  mimeType: string,
): ImageThumbnailWidth | null {
  if (!THUMBNAIL_IMAGE_TYPES.has(mimeType)) return null;
  return imageThumbnailWidthOf(query);
}

export interface ThumbnailResponseInput {
  thumbnails: ImageThumbnails;
  source: ThumbnailSource;
  width: ImageThumbnailWidth;
  /** The request's `If-None-Match`. */
  ifNoneMatch: string | undefined;
  /** The route's caching and security headers, sent on every answer. */
  headers: Record<string, string>;
  /** The original, where it stands in for the thumbnail. Called with the thumbnail's ETag. */
  original: (etag: string) => Response | Promise<Response>;
}

/**
 * The answer to a picture asked at `width`: 304 when `If-None-Match` names
 * this thumbnail, which costs no decode; else the WebP thumbnail. A still
 * picture whose thumbnail is no smaller gets its original instead. At 2048,
 * the viewer's width, a GIF or WebP gets its original, so an animation
 * plays. A picture that cannot be shrunk gets its original at 900 and 2048,
 * and 404 at 160 and 320, so a small tile shows its own placeholder instead
 * of downloading a large original.
 */
export async function thumbnailResponse(input: ThumbnailResponseInput): Promise<Response> {
  const { thumbnails, source, width } = input;
  const etag = `"${thumbnails.keyOf(source, width)}"`;
  const headers = { ...input.headers, ETag: etag };
  const validators = (input.ifNoneMatch ?? "").split(",").map((tag) => tag.trim());
  if (validators.some((tag) => tag === "*" || tag.replace(/^W\//, "") === etag)) {
    return new Response(null, { status: 304, headers });
  }
  if (width === VIEWER_WIDTH && ANIMATED_TYPES.has(source.mimeType)) return input.original(etag);
  const bytes = await thumbnails.bytes(source, width);
  // An animation's thumbnail is its first frame, even when the animation is smaller.
  if (bytes && (bytes.length < source.size || ANIMATED_TYPES.has(source.mimeType))) {
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        ...headers,
        "Content-Length": String(bytes.length),
        "Content-Type": "image/webp",
      },
    });
  }
  if (bytes || ORIGINAL_FALLBACK_WIDTHS.has(width)) return input.original(etag);
  return new Response(JSON.stringify({ error: "No thumbnail for this picture" }), {
    status: 404,
    headers: { "Cache-Control": "no-store", "Content-Type": "application/json" },
  });
}

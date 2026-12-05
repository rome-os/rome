import { imageThumbnailWidthOf, type ImageThumbnailWidth } from "@rome/api-types/image-thumbnails";
import { type ImageThumbnails, THUMBNAIL_IMAGE_TYPES, type ThumbnailSource } from "./thumbnails.js";

/** The width older apps fall back to the original at: they show whatever comes back. */
const ORIGINAL_FALLBACK_WIDTH: ImageThumbnailWidth = 900;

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
  /**
   * The original, for a picture whose thumbnail is no smaller, or one asked
   * at the width older apps show anything at. Called with the thumbnail's ETag.
   */
  original: (etag: string) => Response | Promise<Response>;
}

/**
 * The answer to a picture asked at `width`: 304 when `If-None-Match` names
 * this thumbnail, which costs no decode; else the WebP thumbnail. A still
 * picture whose thumbnail is no smaller gets its original instead. A picture
 * that cannot be shrunk gets its original at 900, the width older apps ask
 * for, and 404 at any other width, so a client shows its own placeholder
 * instead of downloading a large original as a thumbnail.
 */
export async function thumbnailResponse(input: ThumbnailResponseInput): Promise<Response> {
  const { thumbnails, source, width } = input;
  const etag = `"${thumbnails.keyOf(source, width)}"`;
  const headers = { ...input.headers, ETag: etag };
  const validators = (input.ifNoneMatch ?? "").split(",").map((tag) => tag.trim());
  if (validators.some((tag) => tag === "*" || tag.replace(/^W\//, "") === etag)) {
    return new Response(null, { status: 304, headers });
  }
  const bytes = await thumbnails.bytes(source, width);
  // An animation's thumbnail is its first frame, even when the animation is smaller.
  if (bytes && (bytes.length < source.size || source.mimeType === "image/gif")) {
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        ...headers,
        "Content-Length": String(bytes.length),
        "Content-Type": "image/webp",
      },
    });
  }
  if (bytes || width === ORIGINAL_FALLBACK_WIDTH) return input.original(etag);
  return new Response(JSON.stringify({ error: "No thumbnail for this picture" }), {
    status: 404,
    headers: { "Cache-Control": "no-store", "Content-Type": "application/json" },
  });
}

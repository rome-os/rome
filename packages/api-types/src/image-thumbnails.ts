// The widths the instance makes a picture's thumbnail at, for the server
// (packages/core/src/assets/thumbnails.ts) and the clients alike. The iOS app
// keeps a copy that a test holds to this list.

/**
 * The widths, in pixels, a client may ask a picture's thumbnail for with
 * `?w=`. A thumbnail is a WebP no wider or taller than the width: 160 and 320
 * fit small tiles such as an output's row, 900 a picture in a chat, and 2048
 * a picture seen on its own.
 */
export const IMAGE_THUMBNAIL_WIDTHS = [160, 320, 900, 2048] as const;
export type ImageThumbnailWidth = (typeof IMAGE_THUMBNAIL_WIDTHS)[number];

/** A width older apps still ask for, and the one it is served as. */
const LEGACY_WIDTHS: ReadonlyMap<string, ImageThumbnailWidth> = new Map([["600", 900]]);

/**
 * The width a `?w=` query asks for: one of {@link IMAGE_THUMBNAIL_WIDTHS}, or
 * 900 for the 600 older apps ask for; null for anything else.
 */
export function imageThumbnailWidthOf(value: string | undefined): ImageThumbnailWidth | null {
  if (value === undefined) return null;
  return (
    IMAGE_THUMBNAIL_WIDTHS.find((width) => String(width) === value) ??
    LEGACY_WIDTHS.get(value) ??
    null
  );
}

/**
 * A picture's viewer shows its original when the original is at most this
 * many bytes. A larger one shows at 2048 first, with a button that loads the
 * original, which sharing and downloading always use.
 */
export const VIEWER_ORIGINAL_MAX_BYTES = 5 * 1024 * 1024;

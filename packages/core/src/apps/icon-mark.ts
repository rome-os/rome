import { svgToPng } from "./og/rasterize.js";

/** Side of the square mark, sharp for a chat list's icon slot at 3x. */
export const ICON_MARK_SIZE = 96;

/** Side the icon is read at, so a small glyph is still sharp once cropped. */
const READ_SIZE = 256;
/** The clear edge on each side of the mark, as a lucide icon has around its glyph. */
const MARGIN = 8;
/** Largest icon file decoded, in pixels. */
const MAX_INPUT_PIXELS = 64_000_000;

/** An app window, the glyph the dashboard gives an app that has no icon. */
const PLAIN_MARK = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M10 4v4M2 8h20M6 4v4"/></svg>`;

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The smallest box around every pixel covered at least `min` of 255, or null when none is. */
function coveredBox(coverage: Uint8Array, min = 128): (Box & { count: number }) | null {
  let left = READ_SIZE;
  let top = READ_SIZE;
  let right = -1;
  let bottom = -1;
  let count = 0;
  for (let i = 0; i < coverage.length; i++) {
    if ((coverage[i] ?? 0) < min) continue;
    const x = i % READ_SIZE;
    const y = Math.floor(i / READ_SIZE);
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
    count += 1;
  }
  if (count === 0) return null;
  return { left, top, width: right - left + 1, height: bottom - top + 1, count };
}

/**
 * How much of each pixel the icon's glyph covers, 0 to 255. An app icon is
 * most often a glyph on a filled tile, so the glyph is what differs from the
 * tile's color. An icon with no tile is its own shape.
 */
function glyphCoverage(rgba: Uint8Array): Uint8Array | null {
  const alpha = new Uint8Array(rgba.length / 4).map((_, i) => rgba[i * 4 + 3] ?? 0);
  const shape = coveredBox(alpha);
  if (!shape) return null;
  // A rounded square fills its box and a disc 79% of it; line art far less.
  if (shape.count < shape.width * shape.height * 0.6) return alpha;

  // The tile's color inside each edge, past a border. Four of them, since a
  // tile may be a gradient: a pixel close to any one of them is the tile.
  const pixel = (x: number, y: number) => {
    const at = (Math.round(y) * READ_SIZE + Math.round(x)) * 4;
    return [rgba[at] ?? 0, rgba[at + 1] ?? 0, rgba[at + 2] ?? 0] as const;
  };
  const { left, top, width, height } = shape;
  const tile = [
    pixel(left + width / 2, top + height * 0.06),
    pixel(left + width / 2, top + height * 0.94),
    pixel(left + width * 0.06, top + height / 2),
    pixel(left + width * 0.94, top + height / 2),
  ];
  let furthest = 0;
  const distance = new Float32Array(alpha.length);
  for (let i = 0; i < alpha.length; i++) {
    // Plain arithmetic on purpose: this runs for every pixel, on the event loop.
    let nearest = Number.POSITIVE_INFINITY;
    for (const color of tile) {
      const r = (rgba[i * 4] ?? 0) - color[0];
      const g = (rgba[i * 4 + 1] ?? 0) - color[1];
      const b = (rgba[i * 4 + 2] ?? 0) - color[2];
      nearest = Math.min(nearest, r * r + g * g + b * b);
    }
    distance[i] = (Math.sqrt(nearest) * (alpha[i] ?? 0)) / 255;
    furthest = Math.max(furthest, distance[i] ?? 0);
  }
  // A tile with nothing on it.
  if (furthest < 24) return null;
  // Under a fifth of the glyph's contrast is a gradient or a border's edge;
  // from three fifths up, a second color in the glyph is as solid as the first.
  return new Uint8Array(alpha.length).map((_, i) => {
    const share = (distance[i] ?? 0) / furthest;
    return Math.round(Math.min(1, Math.max(0, (share - 0.2) / 0.4)) * 255);
  });
}

/**
 * An app icon's glyph alone, black on nothing, for a client to tint: a PNG
 * {@link ICON_MARK_SIZE} pixels square. The glyph is cropped and centered, so
 * every app's mark is the same size. An icon with no glyph to tell from its
 * tile, or one that cannot be decoded, gives a plain app window.
 */
export async function renderIconMark(icon: { mime: string; bytes: Buffer }): Promise<Buffer> {
  return (await glyphMark(icon).catch(() => null)) ?? svgToPng(PLAIN_MARK, ICON_MARK_SIZE, false);
}

async function glyphMark({ mime, bytes }: { mime: string; bytes: Buffer }): Promise<Buffer | null> {
  const { default: sharp } = await import("sharp");
  const drawable =
    mime === "image/svg+xml"
      ? // Loading fonts is slow, and only a glyph that is a letter needs them.
        await svgToPng(bytes.toString("utf8"), READ_SIZE, bytes.includes("<text"))
      : bytes;
  const rgba = await sharp(drawable, { limitInputPixels: MAX_INPUT_PIXELS })
    .resize(READ_SIZE, READ_SIZE, { fit: "contain", background: "#0000" })
    .toColorspace("srgb")
    .ensureAlpha()
    .raw()
    .toBuffer();
  const coverage = glyphCoverage(rgba);
  // Low, so a paler stroke at the glyph's edge is not cropped off.
  const box = coverage && coveredBox(coverage, 32);
  if (!coverage || !box) return null;

  const mark = Buffer.alloc(rgba.length);
  coverage.forEach((value, i) => {
    mark[i * 4 + 3] = value;
  });
  const side = ICON_MARK_SIZE - 2 * MARGIN;
  const { left, top, width, height } = box;
  return sharp(mark, { raw: { width: READ_SIZE, height: READ_SIZE, channels: 4 } })
    .extract({ left, top, width, height })
    .resize(side, side, { fit: "contain", background: "#0000" })
    .extend({ top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN, background: "#0000" })
    .png()
    .toBuffer();
}

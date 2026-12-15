import { nativeImage, type NativeImage } from "electron";

/** The dashboard's unread color (`--unread`, red-400) in sRGB. */
const UNREAD = { r: 0xe8, g: 0x00, b: 0x10 };

/**
 * A filled dot `size` pixels across, in the premultiplied BGRA layout
 * `nativeImage.createFromBitmap` takes. Its edge is antialiased by how much of
 * each pixel the circle covers.
 */
export function dotBitmap(size: number): Buffer {
  const pixels = Buffer.alloc(size * size * 4);
  const radius = size / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const distance = Math.hypot(x + 0.5 - radius, y + 0.5 - radius);
      const alpha = Math.min(1, Math.max(0, radius - distance + 0.5));
      const at = (y * size + x) * 4;
      pixels[at] = Math.round(UNREAD.b * alpha);
      pixels[at + 1] = Math.round(UNREAD.g * alpha);
      pixels[at + 2] = Math.round(UNREAD.r * alpha);
      pixels[at + 3] = Math.round(255 * alpha);
    }
  }
  return pixels;
}

let dot: NativeImage | null = null;

/**
 * The taskbar's overlay for unread messages: a red dot, whatever the count.
 * Windows draws an overlay at 16 by 16 points, so the image carries the sizes
 * of the common display scales.
 */
export function unreadDot(): NativeImage {
  if (dot) return dot;
  const image = nativeImage.createEmpty();
  for (const scaleFactor of [1, 1.5, 2]) {
    const size = Math.round(16 * scaleFactor);
    image.addRepresentation({ scaleFactor, width: size, height: size, buffer: dotBitmap(size) });
  }
  dot = image;
  return image;
}

// The marks of the services Rome connects, as PNG files clients show by URL.
// Each `service-icons/<file>.svg` is one whole tile, drawn in the default
// theme's (Ember's) light colors; `pnpm service-icons` renders it, and its
// dark twin, into `packages/web/public/service-icons/`, and lists the files
// with their hashes in `@rome/api-types/service-icon-files`. The PNGs are
// committed: an iOS app cannot draw an SVG it downloads.

import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

/** Where the SVG sources live. */
export const SERVICE_ICON_SOURCES = fileURLToPath(new URL("./service-icons/", import.meta.url));

/** Where the PNGs go: the web's public files, which every instance serves. */
export const SERVICE_ICON_PNGS = fileURLToPath(
  new URL("../../../web/public/service-icons/", import.meta.url),
);

/** Where the list of files goes. */
export const SERVICE_ICON_MANIFEST = fileURLToPath(
  new URL("../../../api-types/src/service-icon-files.ts", import.meta.url),
);

/**
 * The theme's colors a tile may use, light to dark, as the web's Ember theme
 * maps them: foreground, background, surface and border. A tile that uses none
 * looks the same in both modes and has no dark file.
 */
const DARK_OF_LIGHT: Readonly<Record<string, string>> = {
  "#1a130f": "#f4f3ef",
  "#f4f3ef": "#0b0907",
  "#fdfcf9": "#14110f",
  "#ece6de": "#37322f",
};

/** The tile in dark mode: each theme color swapped for its dark value at once. */
export function darkServiceIcon(svg: string): string {
  return svg.replace(/#[0-9a-f]{6}\b/gi, (hex) => DARK_OF_LIGHT[hex.toLowerCase()] ?? hex);
}

/** The short content hash a file's URL carries, so a changed file gets a new URL. */
export function serviceIconHash(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex").slice(0, 12);
}

/** The PNGs' side in pixels: the largest mark, 72 points at 3x, with room. */
export const SERVICE_ICON_SIZE = 256;

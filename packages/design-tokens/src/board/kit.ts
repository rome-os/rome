// What every board page shares: color formatting, the page document, and the
// glyphs and mascot read from the repo.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hex, type Rgba } from "../color.ts";

export type { Colors, Mode } from "../checks.ts";

export const PHONE = { w: 412, h: 892 } as const;
export const DESKTOP = { w: 1280, h: 800 } as const;

/** A color as CSS: `#rrggbb`, or `rgb(r g b / a)` when translucent. */
export const css = (c: Rgba) =>
  c.a >= 1
    ? hex(c)
    : `rgb(${[c.r, c.g, c.b].map((x) => Math.round(x * 255)).join(" ")} / ${Math.round(c.a * 1000) / 1000})`;

export const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const ICONS = [
  "menu",
  "checklist",
  "more_vert",
  "add",
  "mic",
  "arrow_upward",
  "home",
  "tag",
  "settings",
  "chevron_right",
  "arrow_back",
  "close",
  "search",
  "keep",
  "notifications",
  "contrast",
  "language",
  "reply",
  "content_copy",
  "delete",
  "link",
  "folder",
  "check",
] as const;
export type Icon = (typeof ICONS)[number];

/** Material Symbols paths from the Android app, the web mascot's paths. */
export type Assets = {
  icons: Record<Icon, string>;
  mascot: { figure: string[]; screen: string; eyes: string[] };
};

export function assets(repo: string): Assets {
  const icons = {} as Record<Icon, string>;
  for (const name of ICONS) {
    const xml = readFileSync(
      join(repo, `android/app/src/main/res/drawable/ic_${name}.xml`),
      "utf8",
    );
    icons[name] = [...xml.matchAll(/android:pathData="([^"]+)"/g)]
      .map((m) => `<path d="${m[1]}"/>`)
      .join("");
  }
  const tsx = readFileSync(
    join(repo, "packages/web/src/components/concierge/RomeMascot.tsx"),
    "utf8",
  );
  const d = [...tsx.matchAll(/d="([^"]+)"/g)].map((m) => m[1] as string);
  // The figure is three paths, then the screen, then the two eyes, in that order.
  if (d.length !== 6)
    throw new Error(`RomeMascot.tsx has ${d.length} paths; the board expects 6. Update assets().`);
  return { icons, mascot: { figure: d.slice(0, 3), screen: d[3] as string, eyes: d.slice(4) } };
}

const BASE = `* { box-sizing: border-box; }
html, body { margin: 0; }
body { font: 14px/1.35 system-ui, -apple-system, Roboto, "PingFang SC", sans-serif; -webkit-font-smoothing: antialiased; }
.ic { fill: currentColor; flex: none; display: block; }
.screen { position: relative; width: 100%; height: 100%; overflow: hidden; }
.mono { font: 11px/1.3 ui-monospace, "SF Mono", Menlo, monospace; }
table { border-collapse: collapse; width: 100%; }
td, th { text-align: left; padding: 6px 8px; font-size: 12px; }
`;

/** One board's HTML document. */
export function page(
  title: string,
  body: string,
  background: string,
  color: string,
  size?: { w: number; h: number },
  extraCss = "",
): string {
  const box = size
    ? `html, body { width: ${size.w}px; height: ${size.h}px; overflow: hidden; }\n`
    : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=${size ? size.w : "device-width"}">
<title>${esc(title)}</title><style>${BASE}${box}${extraCss}</style></head>
<body style="background:${background};color:${color}">${body}</body></html>
`;
}

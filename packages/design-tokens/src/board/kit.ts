// What every board page shares: color formatting, the page document, and the
// glyphs, brand marks and mascot read from the repo. The glyphs are the Android
// app's vector drawables, converted to SVG.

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
  "arrow_downward",
  "home",
  "tag",
  "settings",
  "chevron_right",
  "keyboard_arrow_down",
  "arrow_back",
  "arrow_outward",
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
  "schedule",
  "error",
  "cancel",
  "check_circle_outline",
  "description",
  "image",
  "table",
  "code",
  "graphic_eq",
  "auto_awesome",
  "hub",
  "group",
  "lock",
  "verified_user",
  "chat_bubble",
  "refresh",
  "play_arrow",
  "stop_circle",
  "attach_file",
  "cloud",
  "laptop_mac",
  "repeat",
  "feedback",
  "web",
  "draft",
  "calendar_clock",
  "share",
  "forum",
] as const;
export type Icon = (typeof ICONS)[number];

/** Brand marks drawn in their own colors: the sign-in providers and the AI tools. */
const MARKS = ["google_mark", "microsoft_mark", "chatgpt_mark", "claude_mark"] as const;
export type Mark = (typeof MARKS)[number];

/** An Android vector drawable as SVG: its viewBox and its paths. */
export type Glyph = { box: string; svg: string };

/** Material Symbols and brand marks from the Android app, the web mascot's paths. */
export type Assets = {
  icons: Record<Icon, Glyph>;
  marks: Record<Mark, Glyph>;
  mascot: { figure: string[]; screen: string; eyes: string[] };
};

/** `#AARRGGBB` or `#RRGGBB` as SVG fill attributes. */
function fill(android: string): string {
  const hexes = android.replace("#", "");
  if (hexes.length !== 8) return ` fill="#${hexes}"`;
  const a = Number.parseInt(hexes.slice(0, 2), 16) / 255;
  return ` fill="#${hexes.slice(2)}"${a < 1 ? ` fill-opacity="${Math.round(a * 1000) / 1000}"` : ""}`;
}

/**
 * Converts a vector drawable to SVG. Groups become transforms; a black or
 * themed fill becomes `currentColor`, so a glyph takes its text color, and any
 * other fill (a brand mark's) is kept.
 */
export function vector(xml: string): Glyph {
  const num = (attrs: string, name: string, fallback: number) =>
    Number(attrs.match(new RegExp(`android:${name}="([^"]+)"`))?.[1] ?? fallback);
  const head = xml.match(/<vector\b[^>]*>/)?.[0] ?? "";
  let svg = "";
  for (const m of xml.matchAll(/<(\/?)(group|path)\b([^>]*?)(\/?)>/g)) {
    const [, close, tag, attrs = "", self] = m;
    if (tag === "group") {
      if (close) {
        svg += "</g>";
        continue;
      }
      const px = num(attrs, "pivotX", 0);
      const py = num(attrs, "pivotY", 0);
      // Android applies scale, then rotation, about the pivot, then the translation.
      svg += `<g transform="translate(${num(attrs, "translateX", 0) + px} ${num(attrs, "translateY", 0) + py}) rotate(${num(attrs, "rotation", 0)}) scale(${num(attrs, "scaleX", 1)} ${num(attrs, "scaleY", 1)}) translate(${-px} ${-py})">`;
      if (self) svg += "</g>";
    } else if (!close) {
      const d = attrs.match(/android:pathData="([^"]+)"/)?.[1] ?? "";
      const color = attrs.match(/android:fillColor="(#[0-9A-Fa-f]+)"/)?.[1];
      const own = color && !/^#(FF)?000000$/i.test(color) ? fill(color) : "";
      const rule = /android:fillType="evenOdd"/.test(attrs) ? ` fill-rule="evenodd"` : "";
      svg += `<path d="${d}"${own}${rule}/>`;
    }
  }
  return { box: `0 0 ${num(head, "viewportWidth", 24)} ${num(head, "viewportHeight", 24)}`, svg };
}

export function assets(repo: string): Assets {
  const drawable = (name: string) =>
    vector(readFileSync(join(repo, `android/app/src/main/res/drawable/${name}.xml`), "utf8"));
  const icons = Object.fromEntries(ICONS.map((n) => [n, drawable(`ic_${n}`)])) as Record<
    Icon,
    Glyph
  >;
  const marks = Object.fromEntries(MARKS.map((n) => [n, drawable(n)])) as Record<Mark, Glyph>;
  const tsx = readFileSync(
    join(repo, "packages/web/src/components/concierge/RomeMascot.tsx"),
    "utf8",
  );
  const d = [...tsx.matchAll(/d="([^"]+)"/g)].map((m) => m[1] as string);
  // The figure is three paths, then the screen, then the two eyes, in that order.
  if (d.length !== 6)
    throw new Error(`RomeMascot.tsx has ${d.length} paths; the board expects 6. Update assets().`);
  return {
    icons,
    marks,
    mascot: { figure: d.slice(0, 3), screen: d[3] as string, eyes: d.slice(4) },
  };
}

/** A glyph as an inline SVG at `size` px, in the current text color. */
export function svgGlyph(g: Glyph, size: number, style = ""): string {
  return `<svg class="ic" style="width:${size}px;height:${size}px;${style}" viewBox="${g.box}" aria-hidden="true">${g.svg}</svg>`;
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

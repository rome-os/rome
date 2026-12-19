// The app colors' measured rules, shared by the tests and the board: which
// text pairs clear which WCAG bar.

import type { Platform } from "./tokens.ts";
import { contrast, over, type Rgba } from "./color.ts";
import { native, type Tokens } from "./tokens.ts";

export type Mode = "light" | "dark";
/** Token name → color, for one appearance. */
export type Colors = Record<string, Rgba>;

/** The native colors of one appearance, by token name. */
export function nativeColors(tokens: Tokens, mode: Mode, platform: Platform): Colors {
  return Object.fromEntries(native(tokens, platform)[mode].map((c) => [c.name, c.color.rgba]));
}

/** The app's declared text pairs: foreground, background, and the WCAG bar each clears. */
export const TEXT_PAIRS: [string, string, number][] = [
  ["fg", "bg", 4.5],
  ["sub", "bg", 4.5],
  ["sub", "bubble", 4.5],
  ["sub", "fill", 4.5],
  ["sub", "secondary-card", 4.5],
  ["sub", "secondary-page", 4.5],
  // Below AA by design, as the web's `subtle-foreground`: it never carries a fact the reader needs.
  ["faint", "bg", 2],
  // An accent label, link, checkmark or caret. `primary` is the fill only: it
  // reads under 4:1 as text on the dark page.
  ["primary-text", "bg", 4.5],
  ["primary-text", "bubble", 4.5],
  ["primary-text", "elevated", 4.5],
  ["primary-text", "secondary-card", 4.5],
  ["primary-text", "menu", 4.5],
  ["primary-icon", "menu", 3],
  // A progress mark on its track (Material's `secondaryContainer`).
  ["primary-text", "fill-strong", 3],
  // Material's `outline`: a field's or an outlined button's border.
  ["outline", "bg", 3],
  ["on-primary", "primary", 4.5],
  // The dictation stop square on its recording fill.
  ["on-primary-container", "primary-container", 3],
  ["warning-text", "warn-soft", 4.5],
  ["running-text", "running-soft", 4.5],
  ["destructive", "danger-soft", 3],
  ["destructive-text", "menu", 4.5],
  ["fg", "glass", 4.5],
  ["fg", "menu", 4.5],
];

/** WCAG ratio of a pair; a translucent fill is laid over the page first. */
export function pairContrast(cs: Colors, fg: string, bg: string): number {
  const ground = cs.bg as Rgba;
  const b = cs[bg] as Rgba;
  const back = b.a < 1 ? over(b, ground) : b;
  const f = cs[fg] as Rgba;
  return contrast(f.a < 1 ? over(f, back) : f, back);
}

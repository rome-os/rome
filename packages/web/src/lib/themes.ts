/**
 * Theme definitions — the single source of truth for the dashboard's palettes.
 *
 * A theme carries two things:
 *
 *   - `palette` — a value for every primitive in the canonical scale. The scale
 *     is a fixed set of names (`--neutral-500`, `--red-400`, `--orange-400`);
 *     every theme defines all of them and gives them its own values. Nothing is
 *     shared at runtime: switching theme swaps the values the names hold.
 *   - `light` / `dark` — which primitive each semantic token reads. A theme
 *     picks its own steps, which is how Ember points `--info` at its orange
 *     while Slate points at its blue without either primitive name lying about
 *     the color it holds.
 *
 * `buildThemeCss` (lib/theme.ts) emits the palette plus resolved light values
 * into `[data-theme="<id>"]`, and resolved dark values into
 * `[data-theme="<id>"].dark`. The palette spans both modes — a step number
 * tracks lightness across the whole range — so only the mapping has halves.
 *
 * Palette values are literals (or self-contained expressions such as
 * `color-mix(...)` and shadow lists); source mapping values are
 * `var(--<primitive>)`. The generator substitutes the theme's palette literal
 * into each emitted semantic value. Neither layer inlines a raw color into a
 * component.
 *
 * The scale — every primitive name and why the values are what they are — is
 * documented in `docs/ui/primitive-token/color-primitives.md`.
 *
 * Ember's shared colors come directly from `design/colors.json`, the same JSON
 * file iOS and Android read. The other six Web themes keep their JSON data
 * inside `packages/web/src/lib/theme-data/` with no codegen step.
 *
 * To add a theme, append a definition here. Nothing else changes: the picker,
 * the CSS injection, and the no-flash bootstrap are all data-driven.
 *
 * B-ready seam: `getThemeDefinitions()` in lib/theme.ts returns this array
 * today. When themes become backend-served, that function merges fetched
 * definitions of this exact shape — the generator and injector are unchanged.
 */

import sharedColors from "../../../../design/colors.json" with { type: "json" };
import neutralsData from "./theme-data/neutrals.json" with { type: "json" };
import rampsData from "./theme-data/ramps.json" with { type: "json" };

/** A primitive-token → value map: one theme's whole palette. Keys are primitive
 *  names without the `--` prefix; values are literals or self-contained
 *  expressions. */
export type Palette = Record<string, string>;

/** A semantic-token → source value map. Keys omit the `--` prefix; values
 *  reference a primitive (`var(--neutral-50)`) or are self-contained expressions
 *  (`color-mix(...)`, shadow lists). `buildThemeCss` resolves the references. */
export type ThemeTokens = Record<string, string>;

export type ThemeDefinition = {
  id: string;
  label: string;
  /** Every primitive on the scale, valued for this theme. Spans both modes. */
  palette: Palette;
  /** Light mapping — applied under `[data-theme="<id>"]`. */
  light: ThemeTokens;
  /** Dark mapping — applied under `[data-theme="<id>"].dark`. */
  dark: ThemeTokens;
};

type SharedColorShade = string | { hex: string; alpha: number };

function sharedHex(shade: SharedColorShade): string {
  const raw = typeof shade === "string" ? shade : shade.hex;
  return raw.toLowerCase();
}

/** Elevation scale — four mode-halved steps, spread into every mapping half.
 *  The dark half deepens the ink and widens the blur: a black-at-10% cast
 *  vanishes on dark surfaces. A step's number is its light-half y-offset. The
 *  scale and the rationale for each value:
 *  `docs/ui/primitive-token/elevation-primitives.md`. */
const SHADOWS_LIGHT = {
  "rome-shadow-1": "0 1px 3px 0 rgb(0 0 0 / 0.1), 0 1px 2px -1px rgb(0 0 0 / 0.1)",
  "rome-shadow-4": "0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)",
  "rome-shadow-10": "0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1)",
  "rome-shadow-25": "0 25px 50px -12px rgb(0 0 0 / 0.25)",
} satisfies ThemeTokens;
const SHADOWS_DARK = {
  "rome-shadow-1": "0 1px 3px 0 rgb(0 0 0 / 0.45), 0 1px 2px -1px rgb(0 0 0 / 0.4)",
  "rome-shadow-4": "0 6px 16px -2px rgb(0 0 0 / 0.55), 0 2px 6px -2px rgb(0 0 0 / 0.5)",
  "rome-shadow-10": "0 12px 28px -4px rgb(0 0 0 / 0.6), 0 4px 10px -4px rgb(0 0 0 / 0.5)",
  "rome-shadow-25": "0 25px 60px -12px rgb(0 0 0 / 0.7)",
} satisfies ThemeTokens;

/** The sidebar's unread count: one red with white numerals in every theme
 *  and mode, so a count reads the same everywhere (4.7:1). `destructive` can't
 *  serve it, since dark mode maps it to `red-300`. Like `running`, only the
 *  host gets the utility; it is not in the app token contract. */
const UNREAD_COUNT = {
  unread: "var(--red-400)",
  "unread-foreground": "var(--neutral-0)",
} satisfies ThemeTokens;

/** Deprecated status label tokens, kept as host declarations only.
 *
 *  An app is installed as a built artifact: its CSS was compiled against
 *  whatever the host declared that day, and it inherits these names at mount
 *  rather than carrying values for them. Dropping a name from the host is
 *  therefore not a source-level break a major version covers — an artifact
 *  built before the merge keeps asking for `--brand-foreground`, and an
 *  unstyled label is all it gets back.
 *
 *  So the names outlive their removal from the vocabulary. They hold the value
 *  they held before `-fg` became the family's only foreground, they are absent
 *  from the `@theme inline` map in `@rome-os/ui`, and Tailwind emits no utility
 *  for them — nothing new can reach them, and nothing already built breaks.
 *  They leave once no installed artifact references them.
 *
 *  A theme half spreads the set matching its own neutrals. */
const LEGACY_STATUS_LABELS_WARM_LIGHT = {
  "brand-foreground": "var(--neutral-0)",
  "destructive-foreground": "var(--neutral-0)",
  "success-foreground": "var(--neutral-0)",
  "warning-foreground": "var(--neutral-850)",
  "info-foreground": "var(--neutral-0)",
} satisfies ThemeTokens;
const LEGACY_STATUS_LABELS_WARM_DARK = {
  "brand-foreground": "var(--neutral-0)",
  "destructive-foreground": "var(--neutral-50)",
  "success-foreground": "var(--neutral-950)",
  "warning-foreground": "var(--neutral-900)",
  "info-foreground": "var(--neutral-50)",
} satisfies ThemeTokens;
const LEGACY_STATUS_LABELS_SLATE_LIGHT = {
  "brand-foreground": "var(--neutral-50)",
  "destructive-foreground": "var(--neutral-50)",
  "success-foreground": "var(--neutral-50)",
  "warning-foreground": "var(--neutral-850)",
  "info-foreground": "var(--neutral-50)",
} satisfies ThemeTokens;
const LEGACY_STATUS_LABELS_SLATE_DARK = {
  "brand-foreground": "var(--neutral-950)",
  "destructive-foreground": "var(--neutral-50)",
  "success-foreground": "var(--neutral-950)",
  "warning-foreground": "var(--neutral-900)",
  "info-foreground": "var(--neutral-950)",
} satisfies ThemeTokens;

// ─── Chromatic ramps ──────────────────────────────────────────────────────────
// Stored as JSON in `./theme-data/ramps.json`, with Ember's shared accents
// sourced directly from `design/colors.json` so Web, iOS, and Android cannot
// drift on the default theme.

const RED: Palette = rampsData.red;
const AMBER: Palette = rampsData.amber;
const BLUE: Palette = rampsData.blue;
const BLUE_INDIGO: Palette = rampsData.blueIndigo;
const GREEN_COOL: Palette = rampsData.greenCool;
const GREEN_WARM: Palette = {
  ...rampsData.greenWarm,
  "green-300": sharedHex(sharedColors.success.light),
};
const GREEN_FRESH: Palette = rampsData.greenFresh;
const GREEN_GRASS: Palette = rampsData.greenGrass;

/** Single-hue orange ramp (OKLCH hue 43.7°). Steps 400 and 600 read directly
 *  from `design/colors.json` (`primary` and light `primaryText`), so updating
 *  the shared accent file updates Web, iOS, and Android together. */
const ORANGE: Palette = {
  ...rampsData.orange,
  "orange-400": sharedHex(sharedColors.primary.light),
  "orange-600": sharedHex(sharedColors.primaryText.light),
};

const SKY: Palette = rampsData.sky;
const TEAL: Palette = rampsData.teal;
const VIOLET: Palette = rampsData.violet;
const PINK: Palette = rampsData.pink;

const SHARED_ACCENT_RAMPS: Palette = {
  ...ORANGE,
  ...SKY,
  ...TEAL,
  ...VIOLET,
  ...PINK,
};

// ─── Ember ────────────────────────────────────────────────────────────────────

/** Ember (default) — warm-linen canvas, warm-paper cards, a single-hue orange
 *  accent anchored on `design/colors.json`, and orange standing in for the
 *  informational blue. Shared light neutrals read directly from
 *  `design/colors.json`; dark steps stay on the warm charcoal OKLCH ladder. */
const emberPalette: Palette = {
  ...neutralsData.ember,
  "neutral-0": sharedHex(sharedColors.elevated.light),
  "neutral-50": sharedHex(sharedColors.bg.light),
  "neutral-100": sharedHex(sharedColors.fill.light),
  "neutral-450": sharedHex(sharedColors.sub.dark),
  "neutral-550": sharedHex(sharedColors.sub.light),
  "neutral-900": sharedHex(sharedColors.fg.light),
  ...RED,
  ...GREEN_WARM,
  ...AMBER,
  ...BLUE,
  ...SHARED_ACCENT_RAMPS,
};

const ember: ThemeDefinition = {
  id: "ember",
  label: "Ember",
  palette: emberPalette,
  light: {
    background: "var(--neutral-50)",
    "chat-canvas": "var(--neutral-50)",
    "app-canvas": "var(--neutral-25)",
    foreground: "var(--neutral-900)",

    surface: "var(--neutral-25)",
    "surface-foreground": "var(--neutral-900)",
    "surface-muted": "var(--neutral-100)",
    "surface-muted-foreground": "var(--neutral-600)",
    "surface-elevated": "var(--neutral-0)",
    "surface-hover": "var(--neutral-200)",

    // Muted body text sits at 5.2:1 on the `--muted` fill, the darkest one it
    // is painted on. A lighter step drops it under the 4.5:1 AA bar there.
    "muted-foreground": "var(--neutral-600)",
    "subtle-foreground": "var(--neutral-450)",

    border: "var(--neutral-150)",
    "border-strong": "var(--neutral-300)",
    "border-subtle": "var(--neutral-100)",

    ...SHADOWS_LIGHT,
    "rome-shadow-card-hover": SHADOWS_LIGHT["rome-shadow-4"],

    ring: "var(--orange-400)",
    input: "var(--neutral-150)",

    // Single-hue orange standard (see #4304): `primary` and `brand` share the
    // vibrant orange (`--orange-400`), while light-mode links and hover darken
    // along the same hue (`--orange-600`) to clear AA (4.62:1 on canvas,
    // 5.13:1 with white labels).
    primary: "var(--orange-400)",
    "primary-foreground": "var(--neutral-0)",
    "primary-hover": "var(--orange-600)",
    "primary-text": "var(--orange-600)",

    brand: "var(--orange-400)",
    "brand-fg": "var(--neutral-900)",

    overlay: "color-mix(in srgb, var(--neutral-900) 45%, transparent)",

    secondary: "var(--neutral-200)",
    "secondary-foreground": "var(--neutral-900)",
    muted: "var(--neutral-100)",
    accent: "var(--neutral-200)",
    "accent-foreground": "var(--neutral-900)",

    destructive: "var(--red-400)",
    "destructive-bg": "var(--red-50)",
    "destructive-fg": "var(--red-500)",
    "destructive-border": "var(--red-200)",
    "destructive-hover-bg": "var(--red-100)",

    success: "var(--green-300)",
    "success-bg": "var(--green-50)",
    "success-fg": "var(--green-500)",
    "success-border": "var(--green-150)",

    warning: "var(--amber-400)",
    "warning-bg": "var(--amber-50)",
    "warning-fg": "var(--amber-500)",
    "warning-border": "var(--amber-200)",
    "warning-hover-bg": "var(--amber-100)",

    // Info reads the ember ramp, not the blue one — the Ember palette has no
    // blue in play. At 5.46:1 on `--info-bg` `info-fg` carries the alert title.
    info: "var(--orange-400)",
    "info-bg": "var(--orange-50)",
    "info-fg": "var(--orange-700)",
    "info-border": "var(--orange-100)",

    // The sidebar's running spinner. Blue in every theme, to match the tab
    // badge; `info` is orange under Ember and Ash. Apps receive the variable
    // with the theme, but it is not in the app token contract.
    running: "var(--blue-300)",

    ...UNREAD_COUNT,

    ...LEGACY_STATUS_LABELS_WARM_LIGHT,
  },
  dark: {
    background: "var(--neutral-950)",
    "chat-canvas": "var(--neutral-950)",
    "app-canvas": "var(--neutral-950)",
    foreground: "var(--neutral-50)",

    surface: "var(--neutral-925)",
    "surface-foreground": "var(--neutral-50)",
    "surface-muted": "var(--neutral-850)",
    "surface-muted-foreground": "var(--neutral-450)",
    "surface-elevated": "var(--neutral-850)",
    "surface-hover": "var(--neutral-750)",

    "muted-foreground": "var(--neutral-450)",
    "subtle-foreground": "var(--neutral-500)",

    ...SHADOWS_DARK,
    "rome-shadow-card-hover": SHADOWS_DARK["rome-shadow-4"],

    border: "var(--neutral-700)",
    "border-strong": "var(--neutral-650)",
    "border-subtle": "var(--neutral-850)",

    ring: "var(--orange-400)",
    input: "var(--neutral-700)",

    // In dark mode the vibrant orange clears AA directly as text (5.49:1 on
    // canvas, 5.19:1 on cards, 4.84:1 on elevated surfaces), so `primary`,
    // `primary-text`, and `brand` all resolve to `--orange-400`.
    primary: "var(--orange-400)",
    "primary-foreground": "var(--neutral-0)",
    "primary-hover": "var(--orange-600)",
    "primary-text": "var(--orange-400)",

    brand: "var(--orange-400)",
    "brand-fg": "var(--neutral-950)",

    overlay: "color-mix(in srgb, black 60%, transparent)",

    secondary: "var(--neutral-750)",
    "secondary-foreground": "var(--neutral-50)",
    muted: "var(--neutral-850)",
    accent: "var(--neutral-750)",
    "accent-foreground": "var(--neutral-50)",

    destructive: "var(--red-300)",
    "destructive-bg": "var(--red-800)",
    "destructive-fg": "var(--red-250)",
    "destructive-border": "var(--red-600)",
    "destructive-hover-bg": "var(--red-700)",

    success: "var(--green-200)",
    "success-bg": "var(--green-700)",
    "success-fg": "var(--green-100)",
    "success-border": "var(--green-600)",

    warning: "var(--amber-300)",
    "warning-bg": "var(--amber-700)",
    "warning-fg": "var(--amber-150)",
    "warning-border": "var(--amber-500)",
    "warning-hover-bg": "var(--amber-600)",

    // The dark info chip is an ember-tinted dim surface with glow text — the
    // only saturated callout on the canvas, so a note reads as "lit ember"
    // rather than a generic blue notification.
    info: "var(--orange-400)",
    "info-bg": "var(--orange-900)",
    "info-fg": "var(--orange-200)",
    "info-border": "var(--orange-600)",

    running: "var(--blue-200)",

    ...UNREAD_COUNT,

    ...LEGACY_STATUS_LABELS_WARM_DARK,
  },
};

// ─── Ash ──────────────────────────────────────────────────────────────────────

/** Ash — Ember cooled. Its neutral desaturates Ember's at constant lightness
 *  through the light half (red minus blue held under 10, against up to 33 on
 *  Ember's) so nothing large carries a yellow cast, while the ink steps stay
 *  warm. The dark half is Ember's verbatim. */
const ashPalette: Palette = {
  ...neutralsData.ash,
  ...RED,
  ...GREEN_WARM,
  ...AMBER,
  ...BLUE,
  ...SHARED_ACCENT_RAMPS,
};

const ash: ThemeDefinition = {
  id: "ash",
  label: "Ash",
  palette: ashPalette,
  light: {
    background: "var(--neutral-50)",
    "chat-canvas": "var(--neutral-50)",
    "app-canvas": "var(--neutral-25)",
    foreground: "var(--neutral-900)",

    surface: "var(--neutral-25)",
    "surface-foreground": "var(--neutral-900)",
    "surface-muted": "var(--neutral-150)",
    "surface-muted-foreground": "var(--neutral-600)",
    "surface-elevated": "var(--neutral-0)",
    "surface-hover": "var(--neutral-100)",

    "muted-foreground": "var(--neutral-550)",
    "subtle-foreground": "var(--neutral-500)",

    border: "var(--neutral-300)",
    "border-strong": "var(--neutral-400)",
    "border-subtle": "var(--neutral-200)",

    ...SHADOWS_LIGHT,
    "rome-shadow-card-hover": SHADOWS_LIGHT["rome-shadow-4"],

    ring: "var(--orange-500)",
    // Field edge sits one step darker than the dividers, on purpose: a control
    // should read as a control before you focus it.
    input: "var(--neutral-350)",

    primary: "var(--orange-400)",
    "primary-foreground": "var(--neutral-0)",
    "primary-hover": "var(--orange-600)",
    "primary-text": "var(--orange-600)",

    brand: "var(--orange-400)",
    "brand-fg": "var(--neutral-900)",

    overlay: "color-mix(in srgb, var(--neutral-900) 45%, transparent)",

    secondary: "var(--neutral-150)",
    "secondary-foreground": "var(--neutral-900)",
    muted: "var(--neutral-150)",
    accent: "var(--neutral-100)",
    "accent-foreground": "var(--neutral-900)",

    destructive: "var(--red-400)",
    "destructive-bg": "var(--red-50)",
    "destructive-fg": "var(--red-500)",
    "destructive-border": "var(--red-200)",
    "destructive-hover-bg": "var(--red-100)",

    success: "var(--green-300)",
    "success-bg": "var(--green-50)",
    "success-fg": "var(--green-500)",
    "success-border": "var(--green-150)",

    warning: "var(--amber-400)",
    "warning-bg": "var(--amber-50)",
    "warning-fg": "var(--amber-500)",
    "warning-border": "var(--amber-200)",
    "warning-hover-bg": "var(--amber-100)",

    // Info reads the ember ramp here too.
    info: "var(--orange-500)",
    "info-bg": "var(--orange-50)",
    "info-fg": "var(--orange-700)",
    "info-border": "var(--orange-100)",

    running: "var(--blue-300)",

    ...UNREAD_COUNT,

    ...LEGACY_STATUS_LABELS_WARM_LIGHT,
  },
  dark: { ...ember.dark },
};

// ─── Slate ────────────────────────────────────────────────────────────────────

/** Slate — cool grey canvas, white cards, ink accent, blue info. */
const slatePalette: Palette = {
  ...neutralsData.slate,
  ...RED,
  ...GREEN_COOL,
  ...AMBER,
  ...BLUE,
  ...SHARED_ACCENT_RAMPS,
};

const slate: ThemeDefinition = {
  id: "slate",
  label: "Slate",
  palette: slatePalette,
  light: {
    background: "var(--neutral-50)",
    "chat-canvas": "var(--neutral-50)",
    "app-canvas": "var(--neutral-0)",
    foreground: "var(--neutral-950)",

    surface: "var(--neutral-0)",
    "surface-foreground": "var(--neutral-950)",
    "surface-muted": "var(--neutral-100)",
    "surface-muted-foreground": "var(--neutral-600)",
    "surface-elevated": "var(--neutral-0)",
    "surface-hover": "var(--neutral-100)",

    "muted-foreground": "var(--neutral-500)",
    "subtle-foreground": "var(--neutral-400)",

    border: "var(--neutral-200)",
    "border-strong": "var(--neutral-300)",
    "border-subtle": "var(--neutral-100)",

    ...SHADOWS_LIGHT,
    "rome-shadow-card-hover": SHADOWS_LIGHT["rome-shadow-4"],

    ring: "var(--neutral-900)",
    input: "var(--neutral-200)",

    primary: "var(--neutral-900)",
    "primary-foreground": "var(--neutral-50)",
    "primary-hover": "var(--neutral-800)",
    "primary-text": "var(--neutral-900)",

    brand: "var(--neutral-900)",
    "brand-fg": "var(--neutral-50)",

    overlay: "color-mix(in srgb, var(--neutral-950) 45%, transparent)",

    secondary: "var(--neutral-200)",
    "secondary-foreground": "var(--neutral-900)",
    muted: "var(--neutral-100)",
    accent: "var(--neutral-200)",
    "accent-foreground": "var(--neutral-900)",

    destructive: "var(--red-400)",
    "destructive-bg": "var(--red-50)",
    "destructive-fg": "var(--red-500)",
    "destructive-border": "var(--red-200)",
    "destructive-hover-bg": "var(--red-100)",

    success: "var(--green-300)",
    "success-bg": "var(--green-50)",
    "success-fg": "var(--green-500)",
    "success-border": "var(--green-100)",

    warning: "var(--amber-400)",
    "warning-bg": "var(--amber-50)",
    "warning-fg": "var(--amber-500)",
    "warning-border": "var(--amber-200)",
    "warning-hover-bg": "var(--amber-100)",

    info: "var(--blue-300)",
    "info-bg": "var(--blue-50)",
    "info-fg": "var(--blue-500)",
    "info-border": "var(--blue-100)",

    running: "var(--blue-300)",

    ...UNREAD_COUNT,

    ...LEGACY_STATUS_LABELS_SLATE_LIGHT,
  },
  dark: {
    background: "var(--neutral-950)",
    "chat-canvas": "var(--neutral-950)",
    "app-canvas": "var(--neutral-950)",
    foreground: "var(--neutral-50)",

    surface: "var(--neutral-900)",
    "surface-foreground": "var(--neutral-50)",
    "surface-muted": "var(--neutral-850)",
    "surface-muted-foreground": "var(--neutral-400)",
    "surface-elevated": "var(--neutral-850)",
    "surface-hover": "var(--neutral-750)",

    "muted-foreground": "var(--neutral-400)",
    "subtle-foreground": "var(--neutral-500)",

    ...SHADOWS_DARK,
    "rome-shadow-card-hover": SHADOWS_DARK["rome-shadow-4"],

    border: "var(--neutral-700)",
    "border-strong": "var(--neutral-650)",
    "border-subtle": "var(--neutral-800)",

    ring: "var(--neutral-50)",
    input: "var(--neutral-700)",

    primary: "var(--neutral-50)",
    "primary-foreground": "var(--neutral-950)",
    "primary-hover": "var(--neutral-250)",
    "primary-text": "var(--neutral-50)",

    brand: "var(--neutral-50)",
    "brand-fg": "var(--neutral-950)",

    overlay: "color-mix(in srgb, black 60%, transparent)",

    secondary: "var(--neutral-750)",
    "secondary-foreground": "var(--neutral-50)",
    muted: "var(--neutral-750)",
    accent: "var(--neutral-750)",
    "accent-foreground": "var(--neutral-50)",

    destructive: "var(--red-300)",
    "destructive-bg": "var(--red-800)",
    "destructive-fg": "var(--red-250)",
    "destructive-border": "var(--red-600)",
    "destructive-hover-bg": "var(--red-700)",

    success: "var(--green-200)",
    "success-bg": "var(--green-700)",
    "success-fg": "var(--green-150)",
    "success-border": "var(--green-600)",

    warning: "var(--amber-300)",
    "warning-bg": "var(--amber-700)",
    "warning-fg": "var(--amber-150)",
    "warning-border": "var(--amber-500)",
    "warning-hover-bg": "var(--amber-600)",

    info: "var(--blue-200)",
    "info-bg": "var(--blue-700)",
    "info-fg": "var(--blue-150)",
    "info-border": "var(--blue-600)",

    running: "var(--blue-200)",

    ...UNREAD_COUNT,

    ...LEGACY_STATUS_LABELS_SLATE_DARK,
  },
};

// ─── Pastel themes ────────────────────────────────────────────────────────────

type PastelAccent = "sky" | "teal" | "violet" | "pink";

const pastelLight = (accent: PastelAccent) =>
  ({
    background: "var(--neutral-50)",
    "chat-canvas": "var(--neutral-50)",
    "app-canvas": "var(--neutral-25)",
    foreground: "var(--neutral-900)",

    surface: "var(--neutral-25)",
    "surface-foreground": "var(--neutral-900)",
    "surface-muted": "var(--neutral-150)",
    "surface-muted-foreground": "var(--neutral-600)",
    "surface-elevated": "var(--neutral-0)",
    "surface-hover": "var(--neutral-100)",

    "muted-foreground": "var(--neutral-550)",
    "subtle-foreground": "var(--neutral-500)",

    border: "var(--neutral-300)",
    "border-strong": "var(--neutral-400)",
    "border-subtle": "var(--neutral-200)",

    ...SHADOWS_LIGHT,
    "rome-shadow-card-hover": SHADOWS_LIGHT["rome-shadow-4"],

    ring: `var(--${accent}-800)`,
    input: "var(--neutral-350)",

    primary: `var(--${accent}-550)`,
    "primary-foreground": "var(--neutral-0)",
    "primary-hover": `var(--${accent}-700)`,
    "primary-text": `var(--${accent}-550)`,

    brand: `var(--${accent}-600)`,
    "brand-fg": "var(--neutral-0)",

    overlay: "color-mix(in srgb, var(--neutral-900) 45%, transparent)",

    secondary: "var(--neutral-150)",
    "secondary-foreground": "var(--neutral-900)",
    muted: "var(--neutral-150)",
    accent: "var(--neutral-100)",
    "accent-foreground": "var(--neutral-900)",

    destructive: "var(--red-400)",
    "destructive-bg": "var(--red-50)",
    "destructive-fg": "var(--red-500)",
    "destructive-border": "var(--red-200)",
    "destructive-hover-bg": "var(--red-100)",

    success: "var(--green-300)",
    "success-bg": "var(--green-50)",
    "success-fg": "var(--green-500)",
    "success-border": "var(--green-100)",

    warning: "var(--amber-400)",
    "warning-bg": "var(--amber-50)",
    "warning-fg": "var(--amber-500)",
    "warning-border": "var(--amber-200)",
    "warning-hover-bg": "var(--amber-100)",

    info: "var(--blue-300)",
    "info-bg": "var(--blue-50)",
    "info-fg": "var(--blue-500)",
    "info-border": "var(--blue-100)",

    running: "var(--blue-300)",

    ...UNREAD_COUNT,

    ...LEGACY_STATUS_LABELS_SLATE_LIGHT,
  }) satisfies ThemeTokens;

const pastelDark = (accent: PastelAccent) =>
  ({
    background: "var(--neutral-950)",
    "chat-canvas": "var(--neutral-950)",
    "app-canvas": "var(--neutral-950)",
    foreground: "var(--neutral-50)",

    surface: "var(--neutral-925)",
    "surface-foreground": "var(--neutral-50)",
    "surface-muted": "var(--neutral-850)",
    "surface-muted-foreground": "var(--neutral-400)",
    "surface-elevated": "var(--neutral-850)",
    "surface-hover": "var(--neutral-750)",

    "muted-foreground": "var(--neutral-400)",
    "subtle-foreground": "var(--neutral-450)",

    ...SHADOWS_DARK,
    "rome-shadow-card-hover": SHADOWS_DARK["rome-shadow-4"],

    border: "var(--neutral-700)",
    "border-strong": "var(--neutral-650)",
    "border-subtle": "var(--neutral-850)",

    ring: `var(--${accent}-500)`,
    input: "var(--neutral-700)",

    primary: `var(--${accent}-200)`,
    "primary-foreground": "var(--neutral-950)",
    "primary-hover": `var(--${accent}-100)`,
    "primary-text": `var(--${accent}-200)`,

    brand: `var(--${accent}-300)`,
    "brand-fg": "var(--neutral-950)",

    overlay: "color-mix(in srgb, black 60%, transparent)",

    secondary: "var(--neutral-750)",
    "secondary-foreground": "var(--neutral-50)",
    muted: "var(--neutral-850)",
    accent: "var(--neutral-750)",
    "accent-foreground": "var(--neutral-50)",

    destructive: "var(--red-300)",
    "destructive-bg": "var(--red-800)",
    "destructive-fg": "var(--red-250)",
    "destructive-border": "var(--red-600)",
    "destructive-hover-bg": "var(--red-700)",

    success: "var(--green-200)",
    "success-bg": "var(--green-700)",
    "success-fg": "var(--green-150)",
    "success-border": "var(--green-600)",

    warning: "var(--amber-300)",
    "warning-bg": "var(--amber-700)",
    "warning-fg": "var(--amber-150)",
    "warning-border": "var(--amber-500)",
    "warning-hover-bg": "var(--amber-600)",

    info: "var(--blue-200)",
    "info-bg": "var(--blue-700)",
    "info-fg": "var(--blue-150)",
    "info-border": "var(--blue-600)",

    running: "var(--blue-200)",

    ...UNREAD_COUNT,

    ...LEGACY_STATUS_LABELS_SLATE_DARK,
  }) satisfies ThemeTokens;

const sky: ThemeDefinition = {
  id: "sky",
  label: "Sky",
  palette: {
    ...neutralsData.sky,
    ...RED,
    ...GREEN_FRESH,
    ...AMBER,
    ...BLUE_INDIGO,
    ...SHARED_ACCENT_RAMPS,
  },
  light: pastelLight("sky"),
  dark: pastelDark("sky"),
};

const mint: ThemeDefinition = {
  id: "mint",
  label: "Mint",
  palette: {
    ...neutralsData.mint,
    ...RED,
    ...GREEN_GRASS,
    ...AMBER,
    ...BLUE,
    ...SHARED_ACCENT_RAMPS,
  },
  light: pastelLight("teal"),
  dark: pastelDark("teal"),
};

const lavender: ThemeDefinition = {
  id: "lavender",
  label: "Lavender",
  palette: {
    ...neutralsData.lavender,
    ...RED,
    ...GREEN_FRESH,
    ...AMBER,
    ...BLUE,
    ...SHARED_ACCENT_RAMPS,
  },
  light: pastelLight("violet"),
  dark: pastelDark("violet"),
};

const blossom: ThemeDefinition = {
  id: "blossom",
  label: "Blossom",
  palette: {
    ...neutralsData.blossom,
    ...RED,
    ...GREEN_FRESH,
    ...AMBER,
    ...BLUE,
    ...SHARED_ACCENT_RAMPS,
  },
  light: pastelLight("pink"),
  dark: pastelDark("pink"),
};

/** The themes compiled into the bundle. Order is presentation order in the
 *  picker. The first entry is the default (see DEFAULT_THEME_NAME). */
export const BUILTIN_THEMES: ThemeDefinition[] = [ember, ash, slate, sky, mint, lavender, blossom];

import { PALETTES } from "./palettes.generated.js";

/**
 * Theme definitions: the dashboard's semantic mappings. The palettes come from
 * `palettes.generated.ts`, generated from `packages/design-tokens`; change a
 * palette value there and run `pnpm tokens`.
 *
 * A theme carries two things:
 *
 *   - `palette` — a value for every primitive in the canonical scale. The scale
 *     is a fixed set of names (`--neutral-500`, `--red-400`, `--orange-300`);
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
 * To add a theme, append a definition here. Nothing else changes: the picker,
 * the CSS injection, and the no-flash bootstrap are all data-driven.
 *
 * B-ready seam: `getThemeDefinitions()` in lib/theme.ts returns this array
 * today. When themes become backend-served, that function merges fetched
 * definitions of this exact shape — the generator and injector are unchanged.
 */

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

/** The dark surface ladder every theme's dark half reads, on its own
 *  `--charcoal-*` ramp: the page, then each layer a step lighter (.04 OKLab L),
 *  so a raised card, a floating popover and the borders between them read on a
 *  dark page where a shadow does not. `surface-muted` (recessed inside a card)
 *  sits between the page and a card, darker than the card it is inside. The
 *  apps read the same steps (`docs/ui/semantic-token/app-surfaces.md`). */
const DARK_SURFACES = {
  // The page is true black, so an OLED screen switches those pixels off; the
  // layers above it climb the even charcoal ladder.
  background: "var(--charcoal-950)",
  "chat-canvas": "var(--charcoal-950)",
  "app-canvas": "var(--charcoal-950)",
  "surface-muted": "var(--charcoal-800)",
  muted: "var(--charcoal-800)",
  surface: "var(--charcoal-700)",
  "surface-hover": "var(--charcoal-600)",
  "border-subtle": "var(--charcoal-600)",
  "surface-elevated": "var(--charcoal-500)",
  secondary: "var(--charcoal-400)",
  // A focused or hovered menu row: two steps above the popover, so keyboard
  // focus shows where a menu row hides its outline.
  accent: "var(--charcoal-300)",
  border: "var(--charcoal-300)",
  input: "var(--charcoal-300)",
  "border-strong": "var(--charcoal-100)",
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

// ─── Ember ────────────────────────────────────────────────────────────────────

/** Ember (default) — warm-linen canvas, warm-paper cards, a coral accent, and
 *  warm ember standing in for the informational blue. Its neutral runs warm the
 *  whole way: hand-authored hex through the light half, then OKLCH at hue 55 and
 *  chroma ≤ .009 through the dark half, so the dark canvas reads as warm
 *  charcoal rather than coffee-brown, and its depth still lines up with Slate's.
 *
 *  Steps 250, 350 and 400 are interpolated between their neighbours: no Ember
 *  mapping reads them, but Ash and Slate distinguish depths there, and the scale
 *  is the same set of names under every theme. */
const emberPalette: Palette = PALETTES.ember;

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

    // The action is Deep Coral, the coral one step deeper, so a white label
    // reads at 4.6:1; the apps fill with the same step. It hovers onto Ember
    // Ink, the same hue a step deeper again (5.8:1). A link takes Ember Ink
    // too: it reads at 4.8:1 in a received bubble (`surface-muted`).
    // `brand` keeps the coral.
    primary: "var(--orange-550)",
    "primary-foreground": "var(--neutral-0)",
    "primary-hover": "var(--orange-700)",
    "primary-text": "var(--orange-700)",

    brand: "var(--orange-300)",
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
    // blue in play. At 5.0:1 on `--info-bg` `info-fg` carries the alert title;
    // a lighter step drops it under AA.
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
    ...DARK_SURFACES,
    foreground: "var(--neutral-50)",
    "surface-foreground": "var(--neutral-50)",
    "surface-muted-foreground": "var(--neutral-400)",

    // Text sits on charcoal cards and popovers as well as the black page, so
    // the tiers sit a step lighter: subtle text reads at 4.5:1 on a card.
    "muted-foreground": "var(--neutral-400)",
    "subtle-foreground": "var(--neutral-450)",

    ...SHADOWS_DARK,
    "rome-shadow-card-hover": SHADOWS_DARK["rome-shadow-4"],

    ring: "var(--orange-400)",

    // The fill is the light half's Deep Coral, so a sent message and a button
    // keep a white label (4.6:1). As text the fill reads under 4:1 on a
    // charcoal card, and the coral at 4.2:1 on a popover, so links and
    // highlighted labels take the lighter peach step.
    primary: "var(--orange-550)",
    "primary-foreground": "var(--neutral-0)",
    "primary-hover": "var(--orange-700)",
    "primary-text": "var(--orange-200)",

    brand: "var(--orange-300)",
    "brand-fg": "var(--neutral-950)",

    overlay: "color-mix(in srgb, black 60%, transparent)",
    "secondary-foreground": "var(--neutral-50)",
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
 *  warm — warmth in text and highlights reads as character, warmth across a
 *  full-page canvas reads as a tint. The dark half is Ember's verbatim: those
 *  steps already sit at chroma ≤ .009, so there is no yellow there to remove.
 *
 *  `primary` is Ember's `--orange-550` (white label 4.6:1), and muted text is
 *  `--neutral-550` at 5.2:1 on a card. Don't re-point those at lighter steps
 *  without re-measuring. `brand` stays on the
 *  coral, so logo and marketing marks stay on-brand across themes. */
const ashPalette: Palette = PALETTES.ash;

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

    primary: "var(--orange-550)",
    "primary-foreground": "var(--neutral-0)",
    "primary-hover": "var(--orange-700)",
    "primary-text": "var(--orange-700)",

    brand: "var(--orange-300)",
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
  // Spread rather than copied: the two dark mappings are meant to stay
  // identical, so a future Ember dark change should land here too instead of
  // silently leaving Ash behind.
  //
  // It resolves against Ash's palette, not Ember's, so the two dark halves are
  // no longer pixel-identical: every step from 450 down is shared, but the ink
  // reads `--neutral-50`, and Ash's is its own cooler near-white (.985 against
  // Ember's .964). That is the theme being consistent with itself — Ash is
  // Ember cooled, in both modes — rather than borrowing Ember's swatch.
  dark: { ...ember.dark },
};

// ─── Slate ────────────────────────────────────────────────────────────────────

/** Slate — cool grey canvas, white cards, ink accent, blue info. Modeled after
 *  shadcn's neutral preset: `primary`, `brand` and the focus ring all read the
 *  ink end of the neutral ramp, which is also why Slate is the one theme whose
 *  accent inverts between modes. Its orange ramp is Ember's, carried but unread.
 *
 *  Steps 25, 150, 350, 450, 550 and 925 are interpolated between their
 *  neighbours: no Slate mapping reads them, but Ember and Ash distinguish depths
 *  there, and the scale is the same set of names under every theme. */
const slatePalette: Palette = PALETTES.slate;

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
    ...DARK_SURFACES,
    foreground: "var(--neutral-50)",
    "surface-foreground": "var(--neutral-50)",
    "surface-muted-foreground": "var(--neutral-400)",

    "muted-foreground": "var(--neutral-400)",
    "subtle-foreground": "var(--neutral-450)",

    ...SHADOWS_DARK,
    "rome-shadow-card-hover": SHADOWS_DARK["rome-shadow-4"],

    ring: "var(--neutral-50)",

    primary: "var(--neutral-50)",
    "primary-foreground": "var(--neutral-950)",
    "primary-hover": "var(--neutral-250)",
    "primary-text": "var(--neutral-50)",

    brand: "var(--neutral-50)",
    "brand-fg": "var(--neutral-950)",

    overlay: "color-mix(in srgb, black 60%, transparent)",
    "secondary-foreground": "var(--neutral-50)",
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
// Sky, Mint, Lavender and Blossom are modeled on Ash. They share one mapping,
// parameterized by the accent ramp it reads, and both halves keep Ash's
// structure: the surfaces stay near-neutral and color goes only where a hand
// lands.
//
//   - The neutral ramp follows Ash's lightness step for step and is cool and
//     nearly achromatic: OKLCH chroma never above .004, hue 210–280. Nothing large
//     takes the theme's color, so a canvas reads as white or grey with a cool
//     hint, and never as a tint. Dark is the same
//     ramp, a near-neutral charcoal.
//   - Color reaches `primary` (buttons, the user's message bubble, links),
//     `primary-hover`, `ring`, `brand`, and nothing else. The accent is a dusty,
//     low-chroma mid-tone of the hue, held just inside AA for a white label.
//   - Each theme's accent is its own hue ramp (`--sky-*`, `--teal-*`, `--violet-*`,
//     `--pink-*`), defined once above and carried by every theme, and the factory
//     below reads the ramp it is given. `--orange-*` keeps Ember's values here.
//     Status ramps stay apart from the accent.
//
// Steps the mapping picks, and why:
//   - `primary` is step 550 of the accent: a white label clears AA on it, and it
//     clears AA as link ink on the canvas. Moving it lighter breaks both. `brand`
//     is step 600 in light with a white label, because `text-brand` is body text
//     on the canvas, a card and a 15% tint of itself, and step 600 clears AA on all
//     three. In dark it is the soft step 300 with dark ink, which clears AA on the
//     dark surfaces.
//   - `ring` is step 800 in light and step 500 in dark. The gate holds the ring
//     3:1 away from the canvas *and* from the primary fill, so it sits on the
//     opposite side of the primary from the canvas: deeper than the primary on a
//     light canvas, dimmer than it on a dark one. The dark primary is therefore a
//     pale step 200 (L .875–.895); a mid-tone leaves no room for a ring.
//     `--neutral-700`, the dark `input`, sits at L .30 for the same reason: a
//     lighter field edge pushes the ring, and so the primary, lighter.
//   - Dark muted text is `--neutral-400` and the third tier `--neutral-450`: the
//     light half's `--neutral-500` is held at AA on the canvas, which puts it too
//     dim to carry a dark canvas.

/** The accent ramps a pastel theme can read. */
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
    // One step darker than the dividers, as in Ash: a field reads as a field
    // before you focus it.
    input: "var(--neutral-350)",

    primary: `var(--${accent}-550)`,
    "primary-foreground": "var(--neutral-0)",
    "primary-hover": `var(--${accent}-700)`,
    "primary-text": `var(--${accent}-550)`,

    // Text-safe in light: `text-brand` paints the canvas, a card and a 15% tint of
    // itself, so it takes the deeper step 600 with a white label rather than the
    // soft step 300 the dark half uses.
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
    ...DARK_SURFACES,
    // The ring is the accent's 500, held to 3:1 against the 200 primary fill.
    // The field edge and the secondary fill keep the shared steps, so both
    // show on a popover; the ring meets them at about 2.8:1 and 3:1.
    foreground: "var(--neutral-50)",
    "surface-foreground": "var(--neutral-50)",
    "surface-muted-foreground": "var(--neutral-400)",

    "muted-foreground": "var(--neutral-400)",
    "subtle-foreground": "var(--neutral-450)",

    ...SHADOWS_DARK,
    "rome-shadow-card-hover": SHADOWS_DARK["rome-shadow-4"],

    ring: `var(--${accent}-500)`,

    primary: `var(--${accent}-200)`,
    "primary-foreground": "var(--neutral-950)",
    "primary-hover": `var(--${accent}-100)`,
    "primary-text": `var(--${accent}-200)`,

    brand: `var(--${accent}-300)`,
    "brand-fg": "var(--neutral-950)",

    overlay: "color-mix(in srgb, black 60%, transparent)",
    "secondary-foreground": "var(--neutral-50)",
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

// ─── Sky ───────────────────────────────────────────────────────────────────

/** Sky — Ash's structure on a cool, near-achromatic neutral (hue 262) with a dusty
 *  sky-blue accent (hue 242). `--blue-*` is rotated toward indigo (hue 270), so the
 *  informational blue stays distinguishable from the brand blue. */
const skyPalette: Palette = PALETTES.sky;

const sky: ThemeDefinition = {
  id: "sky",
  label: "Sky",
  palette: skyPalette,
  light: pastelLight("sky"),
  dark: pastelDark("sky"),
};

// ─── Mint ──────────────────────────────────────────────────────────────────

/** Mint — Ash's structure on a cool grey neutral (hue 210) with a seafoam-sage
 *  accent (hue 174) at low chroma, so it reads as eucalyptus and not as a success
 *  state. `--green-*` is a yellower grass green (hue 135), which keeps the two apart.
 *  The accent is held a notch darker than its siblings: a green clears AA for a
 *  white label at lower lightness. */
const mintPalette: Palette = PALETTES.mint;

const mint: ThemeDefinition = {
  id: "mint",
  label: "Mint",
  palette: mintPalette,
  light: pastelLight("teal"),
  dark: pastelDark("teal"),
};

// ─── Lavender ──────────────────────────────────────────────────────────────

/** Lavender — Ash's structure on a cool neutral (hue 280) with a quiet blue-violet
 *  accent (hue 286), between indigo and a true lilac. The informational
 *  blue stays the standard hue-250 ramp, a clear step away from the brand. */
const lavenderPalette: Palette = PALETTES.lavender;

const lavender: ThemeDefinition = {
  id: "lavender",
  label: "Lavender",
  palette: lavenderPalette,
  light: pastelLight("violet"),
  dark: pastelDark("violet"),
};

// ─── Blossom ───────────────────────────────────────────────────────────────

/** Blossom — Ash's structure on a cool, essentially achromatic neutral (hue 280, so
 *  nothing large goes pink) with a dusty mauve-rose accent (hue 352). The accent
 *  leans toward blue, away from the red ramp (hue 27), so it reads as a quiet pink
 *  and a destructive action is not mistaken for the brand. */
const blossomPalette: Palette = PALETTES.blossom;

const blossom: ThemeDefinition = {
  id: "blossom",
  label: "Blossom",
  palette: blossomPalette,
  light: pastelLight("pink"),
  dark: pastelDark("pink"),
};

/** The themes compiled into the bundle. Order is presentation order in the
 *  picker. The first entry is the default (see DEFAULT_THEME_NAME). */
export const BUILTIN_THEMES: ThemeDefinition[] = [ember, ash, slate, sky, mint, lavender, blossom];

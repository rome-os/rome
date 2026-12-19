# App Surfaces

A semantic token doc for the iOS and Android apps' surface role group. [ui-semantic-tokens.md](../../authoring/ui-semantic-tokens.md) is the rulebook. A surface token sets the fill of a region, never its text. The tokens live in `packages/design-tokens/tokens/native.tokens.json`; iOS reads them as `Palette.<name>`, Android as `RomeColors.<name>`.

The roster: `canvas`, `surface-sunken`, `surface-raised`, `surface-floating`, `surface-overlay`, `fill-subtle`, `fill`, `fill-strong`, `hair`.

The apps' component colors (`bubble`, `drawer`, `secondary-card`, `glass`, `menu` and the rest) alias these tokens of the same appearance; the component table below lists them.

## Why this name

Each surface names its layer: how far above the page it sits, never what it paints or how light it is. The same layer reads lighter in dark and stays white in light, so a name built on lightness would invert, and a name built on a part (`drawer-field`) multiplied into one token per part sharing a handful of values. A fill names its strength, because it is the text color at an alpha and reads on any layer.

> Prefer: `surface-floating` on the composer, because it floats over the scrolling transcript.
> Over: Material's `surfaceContainerLowest` on it, because it is white in the light mockup. In dark mode that role is the darkest one and the composer sinks below the page.

## Usage statement

- `canvas` — Used for the page every screen starts from: Chat, Settings, the Agent page. Not used for a sheet, which floats.
- `surface-sunken` — Used for a region recessed into what holds it, and for the light page's bubble. Not used for a card.
- `surface-raised` — Used for a layer one step up: a card, a dark bubble, a grouped list, the dark drawer. Not used for a control over scrolling content.
- `surface-floating` — Used for a control or sheet floating over scrolling content, and the drawer's selected row. Not used for a card in the transcript.
- `surface-overlay` — Used for the top layer: a menu, a popover, a segment thumb. Not used for a sheet, which sits below a menu it opens.
- `fill-subtle` — Used for a field or a track on any layer. Not used as a resting row.
- `fill` — Used for a secondary button, a chip, a pressed row, an icon tile. Not used for a divider.
- `fill-strong` — Used for a selected track or a chart's plain bars. Not used behind text that must clear AA without measuring.
- `hair` — Used for a divider and the edge of a floating layer. Not used as a fill.

## Theme mapping

The surfaces alias Ember's `--neutral-*` steps in light and its `--charcoal-*` ladder in dark, both in the [color primitives](../primitive-token/color-primitives.md). The fills are `--neutral-900` in light and `--neutral-50` in dark at the alpha shown.

| Token | Light | Dark | Web token on the same step |
|---|---|---|---|
| `canvas` | `--neutral-50` | `--charcoal-950` (true black) | `chat-canvas` |
| `surface-sunken` | `--neutral-100` | `--charcoal-800` | `surface-muted` |
| `surface-raised` | `--neutral-0` | `--charcoal-700` | `surface` |
| `surface-floating` | `--neutral-0` | `--charcoal-500` | `surface-elevated` |
| `surface-overlay` | `--neutral-0` | `--charcoal-300` | `border` (dark) |
| `fill-subtle` | 5% | 7% | — |
| `fill` | 8% | 10% | — |
| `fill-strong` | 12% | 14% | — |
| `hair` | 9% | `--neutral-0` at 10% | — |

The component colors:

| Component | Light | Dark |
|---|---|---|
| `bg`, `secondary-page` | `canvas` | `canvas` |
| `bubble`, `drawer` | `surface-sunken` | `surface-raised` |
| `elevated`, `secondary-card` | `surface-raised` | `surface-raised` |
| `drawer-selected` | `surface-raised` | `surface-floating` |
| `sheet` | `canvas` | `surface-floating` |
| `glass` (Android) | `--neutral-0` at 88% | `--charcoal-500` at 94%, so it stays above a bubble over the black page |
| `menu` (Android), `mark-fill` | `surface-raised` or `surface-overlay` | `surface-overlay` |
| `segment-thumb` | `surface-raised` | `--neutral-650`, so it stands above a `secondary-fill` track inside a card |
| `drawer-page` | `--neutral-250` | `canvas` |
| `pressed`, `secondary-fill` | `fill` | `fill` |
| `drawer-field` | `fill-subtle` | `fill-subtle` |
| `chart-bar` | `fill-strong` | `fill-strong` |
| `glass-edge` (Android) | `hair` | `hair` |
| `outline` (Android) | `--neutral-500` | `faint` |

## Constraints

- In dark mode `canvas` is true black, so an OLED screen switches the page's pixels off, as Apple's dark base layer does. Every other surface sits above it; a shadow does not show on it, so a floating layer carries `hair`. `[mech]`
- In dark mode `canvas`, `surface-raised`, `surface-floating` and `surface-overlay` stand at least 4 L* apart, and `surface-sunken` sits between the page and a raised surface. `tokens.test.ts` checks both. `[mech]`
- In light mode every layer above the page is white: a floating or overlay layer is told apart by its shadow and `hair`, not its fill. `[mech]`
- A floating or overlay layer carries `hair` in dark mode, because its step alone does not part it from a raised surface behind it. `[mech]`
- Chat and a second-level page share `canvas`, so moving between them never changes the page's lightness. `[mech]`
- A fill or a surface changes only alongside the text pairs measured on it in `TEXT_PAIRS` (`packages/design-tokens/src/checks.ts`). `[mech]`
- `primary` is a fill: the sent bubble, the send button, a filled button, a switch track. An accent label, link, checkmark, caret or tint reads `primary-text`, and an accent glyph `primary-icon`, as on the web, because `primary` measures under 4:1 as text on the dark page. Marks, dots and badges read `brand`. `[mech]`
- A native token is an alias of a step. A literal carries `offScale` with its reason, unless it is black or white at an alpha. `tokens.test.ts` checks it. `[mech]`

## Examples

- Positive: the Android composer on `glass` with `glass-edge`. It reads above the page and above a bubble scrolling under it, in both modes.
- Positive: a Settings row's icon tile on `fill` inside a `secondary-card`; the same tile reads inside a dark bubble without a token of its own.
- Negative: an Android card on `surfaceContainerLowest`. It is white in light mode and passes review there; in dark mode it is the darkest role and the card sinks below the page.
- Negative: a new `drawer-search` token at its own opaque step. It looks right on the board it was drawn on, and turns into a hole on the next layer up; `fill-subtle` reads on both.

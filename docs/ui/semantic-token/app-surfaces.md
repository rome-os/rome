# App Surfaces

A semantic token doc for the iOS and Android apps' surface role group. [ui-semantic-tokens.md](../../authoring/ui-semantic-tokens.md) is the rulebook. A surface token sets the fill of a region, never its text. The tokens live in `packages/design-tokens/tokens/native.tokens.json`; iOS reads them as `Palette.<name>`, Android as `RomeColors.<name>`.

The roster: `bg`, `sheet`, `drawer-page`, `elevated`, `bubble`, `fill`, `pressed`, `fill-strong`, `secondary-page`, `secondary-card`, `secondary-fill`, `drawer`, `drawer-field`, `drawer-selected`, `glass`, `glass-edge`, `menu`.

## Why this name

Each token names the part of the app it paints, never its lightness, as the web's [surfaces](surfaces.md) do. The apps draw native screens rather than the web's cards on a canvas, so their parts differ: a bubble, a drawer, a second-level page.

> Prefer: `elevated` on the header's avatar disc, because the disc is raised off the page.
> Over: Material's `surfaceContainerLowest` on the disc, because it is white in the light mockup. In dark mode that role is the darkest one and the disc sinks below the page.

## Usage statement

- `bg` — Used for a first-level page: Chat, Apps, the Agent page. Not used for Settings, which is a second-level page.
- `sheet` — Used for a half-height sheet over a page. Not used for a full-screen page.
- `drawer-page` — Used for the page while the drawer pushes it aside. Not used for a page at rest.
- `elevated` — Used for a layer raised off the page: the avatar disc, a card in a chat. Not used for a control that floats over scrolling content.
- `bubble` — Used for the Agent's message. Not used for the guardian's message, which takes `primary`.
- `fill` — Used for a recessed fill on the page or a bubble: a track, a code block, a secondary button. Not used inside a Settings card.
- `pressed` — Used for a row while it is pressed. Not used as a resting fill.
- `fill-strong` — Used for a fill a step stronger than `fill`. Not used for a hairline.
- `secondary-page` — Used for a second-level page: Settings, an app. Not used for Chat.
- `secondary-card` — Used for a grouped list's card on a second-level page. Not used on a first-level page.
- `secondary-fill` — Used for an icon tile or a track inside a `secondary-card`. Not used on the page itself.
- `drawer` — Used for the drawer's board. Not used for the page beside it.
- `drawer-field` — Used for a field or disc on the drawer: search, the gear. Not used for the selected row.
- `drawer-selected` — Used for the drawer's selected row. Not used for a card in a chat.
- `glass` — Used on Android for a control floating over the page: the header's buttons, the composer, the status capsule. Not used on iOS, which draws system glass.
- `glass-edge` — Used on Android for the hairline around a glass control or a menu. Not used for a divider in a list, which takes `hair`.
- `menu` — Used on Android for a menu's groups. Not used for a sheet.

## Theme mapping

Every token aliases a step of the [Ember `--neutral-*` scale](../primitive-token/color-primitives.md). `glass` is its step at 88% alpha, and `glass-edge` in dark is `--neutral-0` at 10%.

| Token | Light | Dark |
|---|---|---|
| `bg` | `--neutral-50` | `--neutral-950` |
| `sheet` | `--neutral-50` | `--neutral-925` |
| `drawer-page` | `--neutral-250` | `--neutral-925` |
| `elevated` | `--neutral-0` | `--neutral-900` |
| `bubble` | `--neutral-150` | `--neutral-850` |
| `fill` | `--neutral-100` | `--neutral-800` |
| `pressed` | `--neutral-100` | `--neutral-800` |
| `fill-strong` | `--neutral-250` | `--neutral-750` |
| `secondary-page` | `--neutral-200` | `--neutral-850` |
| `secondary-card` | `--neutral-0` | `--neutral-750` |
| `secondary-fill` | `--neutral-100` | `--neutral-700` |
| `drawer` | `--neutral-150` | `--neutral-900` |
| `drawer-field` | `--neutral-250` | `--neutral-750` |
| `drawer-selected` | `--neutral-0` | `--neutral-750` |
| `glass` | `--neutral-0` at 88% | `--neutral-750` at 88% |
| `glass-edge` | `--neutral-250` | `--neutral-0` at 10% |
| `menu` | `--neutral-100` | `--neutral-700` |

## Constraints

- In dark mode no surface sits below `bg`. A step below the page reads as a hole, and a shadow does not show on it. `tokens.test.ts` checks every token in the roster. `[mech]`
- In dark mode the page, a bubble, a glass control and a menu stand at least 4 L* apart, so each edge reads on an OLED panel. `[mech]`
- In dark mode `drawer` sits a step above `bg` and `drawer-selected` a step above `drawer`. Android's drawer covers the page and iOS's pushes it aside; on both the board and the page stay apart. `[mech]`
- In light mode a raised layer is white and the drawer a step darker than the page: the stack reverses between modes, as on the web. `[mech]`
- `glass` and `menu` carry `glass-edge`, because their fill alone does not part them from a bubble behind them. `[mech]`
- A fill changes only alongside the text tokens measured on it in `TEXT_PAIRS` (`packages/design-tokens/src/checks.ts`). `[mech]`

## Examples

- Positive: the Android composer on `glass` with `glass-edge`. It reads above the page and above a bubble scrolling under it, in both modes.
- Positive: a Settings row's icon on `secondary-fill` inside a `secondary-card`.
- Negative: an Android card on `surfaceContainerLowest`. It is white in light mode and passes review there; in dark mode it is the darkest role and the card sinks below the page.
- Negative: the drawer's selected row on `elevated`. It works while the board is darker than the page, and vanishes once the board takes the same step in dark mode.

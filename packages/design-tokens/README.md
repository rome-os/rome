# @rome/design-tokens

The one source of Rome's colors for the web dashboard, the iOS app and the Android app. The layer model and the rules for using the tokens are in [`docs/design-system.md`](../../docs/design-system.md#platforms).

## What it holds

The sources are [DTCG](https://www.designtokens.org/tr/drafts/format/) files in `tokens/`:

- `ramps.tokens.json` — the hue ramps every theme carries, with their variants (`green-warm`, `blue-indigo`).
- `themes/<id>.tokens.json` — one theme's palette: its neutral scale, its `charcoal` dark surface ladder, and the ramp variant it extends for each hue.
- `native.tokens.json` — the iOS and Android apps' colors in each appearance: the surface layers and fills ([`app-surfaces.md`](../../docs/ui/semantic-token/app-surfaces.md)) aliasing Ember's steps, and the component colors aliasing those layers. A token with an `offScale` extension is a literal on purpose, and says why.

Rome's own fields sit under `$extensions["cc.romeos"]`: `alpha` on an aliased color, `offScale`, and `platforms` for a token one app reads alone.

## What it generates

`pnpm tokens` writes, from the repo root:

| File | Reader |
|---|---|
| `packages/web/src/lib/palettes.generated.ts` | `themes.ts`, as each theme's `palette` |
| `ios/Rome/Design/PaletteTokens.generated.swift` | the iOS app, as `Palette.<name>` |
| `android/app/src/main/java/cc/romeos/mobile/ui/RomeColors.kt` | the Android app, as `RomeColors`; `Theme.kt` lays it on Material's roles |
| `.artideck/artifacts/artboard/rome-design-tokens/` | the ArtiDeck board |

The generated files are committed. Xcode and Gradle build them with no step of their own, and the web imports one module.

## The board

The board draws the main screens of all three platforms in light and dark from the tokens: the dashboard's chat with a menu and its Settings under a dialog; each app's Chat, drawer, a menu with a sheet, Settings and Agent page. Lists, buttons, cards, menus and sheets show how the tokens combine. It also shows both surface ladders, the apps' text contrast and every theme's scale. Open it in ArtiDeck, or render it to PNG files:

```sh
pnpm tokens:images                 # into the board's images/ folder, which Git ignores
pnpm tokens:images --out <dir> --only android-dark
```

The images need Chrome or Chromium; set `CHROME` to its binary when it is not in a usual place. Exploratory boards go in an ArtiDeck `draft-*` folder, which Git ignores.

## Checks

`pnpm --filter @rome/design-tokens test`, part of `pnpm test:unit`, fails when:

- a generated file differs from what the sources produce (`pnpm tokens:check` runs the same comparison);
- a dark app surface sits below the page, or the canvas, raised, floating and overlay layers stand under 4 L* apart;
- an app text pair in `TEXT_PAIRS` (`src/checks.ts`) misses its WCAG bar in either appearance;
- a native literal carries no `offScale`, unless it is black or white at an alpha;
- a palette primitive carries an alpha, which the web would drop;
- `native.light` and `native.dark` give one token different `platforms`.

The web's own pairs are measured in `packages/web/src/lib/themes-contrast.test.ts`.

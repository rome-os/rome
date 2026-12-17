# `rome-web`

The Rsbuild SPA dashboard, served by the backend. Guardian-only. It owns the theme values (`src/lib/themes.ts`) that `@rome-os/ui` maps to utilities, and its `mock/` tree is a second implementation of the API.

## Playbook

- Before changing UI, tokens, themes, or component choice, read [`docs/design-system.md`](../../docs/design-system.md).
- Before adding or editing a string a guardian reads, read [`docs/ui/VOICE.md`](../../docs/ui/VOICE.md). A copy change lands in every locale under `src/i18n/locales/`, not just `en`.
- Before adding or editing a mock handler, read [`docs/dashboard-mock-mode.md`](../../docs/dashboard-mock-mode.md).
- When working without a backend, run `pnpm start:web:mock` and open http://localhost:3200.
- When changing a `ui/` primitive or a token, open `/dev/gallery` under `pnpm start:web` — a value defined in only one half of a theme shows up as a broken specimen immediately.
- When bumping `@radix-ui/react-dialog`, read the Radix trap in [`packages/ui/AGENTS.md`](../ui/AGENTS.md): this package pins it too, for `file-browser/ContextMenu.tsx`, and the two pins move together.
- When debugging Storybook through Codex, prefer its built-in browser over launching another Chrome instance.

## Traps

**A component that reaches past the semantic tokens renders correctly in the theme you are looking at and breaks in every other one.** Naming a primitive or a raw color compiles, passes lint, and passes the test suite. Theming and dark mode both ride on the semantic indirection, and primitives are referenced in exactly one place: the theme mappings in `src/lib/themes.ts`. [`docs/design-system.md`](../../docs/design-system.md#colors) names what to write instead.

**Focus renders invisible when only part of the outline recipe is written.** These components carry a base that zeroes the outline style, so the width utility alone resolves to no outline. Nothing reports it — the control simply stops showing focus. [`docs/design-system.md`](../../docs/design-system.md#focus-and-invalid-states) carries the full set.

**A mock handler that decides something rather than describing it drifts silently.** Nothing fails when core moves and the fixtures do not. Import the rule from `@rome/api-types` instead of restating a derivation, catalog, value set, or status mapping.

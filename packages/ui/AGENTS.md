# `@rome-os/ui`

The shared React component kit, published to npm. Consumers reach every JS and TS export through `dist/`, which `tsc` produces and git does not track. The stylesheets (`./styles.css`, `./markdown.css`) are the only exports pointing at `src/`.

## Playbook

- Before changing exports, dependencies, or a component's stylesheet, read [`docs/ui-kit.md`](../../docs/ui-kit.md).
- Before touching token wiring or `src/styles.css`, read [`docs/design-system.md`](../../docs/design-system.md).
- After editing a `.ts` or `.tsx` file here, run `pnpm --filter @rome-os/ui build` before trusting a consumer's test run.

## Traps

**A `.ts` or `.tsx` edit here is invisible to consumers until the kit is rebuilt.** Every JS and TS entry in `exports` targets `dist/` — the barrel, each component subpath, and `./cn`. Only `pnpm install`'s `prepare` and an explicit build refresh it, and nothing in `packages/web`'s dev server or test script does. A stale `dist/` surfaces as a behavioral bug in the consumer with no matching cause in the source — the symptom that sent us hunting for a phantom `tailwind-merge` 2.x pin was web's radius-merge tests failing against a `dist/cn.js` built before the numbered radius scale was registered.

# Rome

A pnpm monorepo. All TypeScript code lives under `packages/*` and `rome_apps/*`; the native iOS app lives in `ios/`, the native Android app in `android/`. Runtime dependencies are declared in `packages/core` — the root `package.json` holds only the dev toolchain, and its scripts delegate to the right workspace via `pnpm --filter`.

- `packages/core/` (`@rome/core`) — backend runtime: Hono server, agent/action/event subsystems, DB, channel adapters. `src/index.ts` wires the object graph via dependency injection.
- `packages/web/` (`rome-web`) — Rsbuild SPA dashboard, served by the backend. Guardian-only.
- `packages/ui/` (`@rome-os/ui`) — shared React component kit for the dashboard and apps.
- `packages/app-runtime-sdk/` (`@rome-os/app-runtime`) and `packages/app-web-sdk/` (`@rome-os/app-web-sdk`) — SDKs consumed by apps.
- `packages/desktop/` (`rome-desktop`) — Electron shell.
- `packages/cdp-client/` (`rome-cdp-client`) — standalone CDP client.
- `rome_apps/*` — runtime-loaded apps (plugins), each a workspace package.
- `ios/` — native iOS app (SwiftUI, Xcode project). Not a pnpm workspace member; read [`ios/AGENTS.md`](ios/AGENTS.md) before working in it.
- `android/` — native Android app (Kotlin, Jetpack Compose, Gradle project). Not a pnpm workspace member; read [`android/AGENTS.md`](android/AGENTS.md) before working in it.

## Playbook

- Before starting work that takes more than one PR, file a tracking issue as [`docs/authoring/prs.md`](docs/authoring/prs.md#tracking) says.
- Before opening a PR, read [`docs/authoring/prs.md`](docs/authoring/prs.md).
- Before changing code, follow the [established patterns](DEVELOPMENT.md#established-patterns).
- Before explaining a concept or asserting how a surface behaves, check [`docs/`](docs/README.md) and link instead of re-deriving.
- Before naming a chat, thread, account, agent, connection or their operations in code, UI copy or docs, use the words in [`docs/domains/`](docs/domains/README.md) and in the docs of [`docs/design/`](docs/design/template.md) that it names. When a rule there changes, change the word's entry in the same PR as the code.
- Before building or editing an app, read [`rome_apps/AGENTS.md`](rome_apps/AGENTS.md).
- When moving or renaming source files, use the `move-code` skill ([`.claude/skills/move-code`](.claude/skills/move-code/SKILL.md)).
- When handling code review on an open PR, use the `/babysit-pr` skill ([`.claude/skills/babysit-pr`](.claude/skills/babysit-pr/SKILL.md)). It answers review feedback through `respond-to-review`, fixes failing CI, and resolves merge conflicts until the PR is clean.
- When writing prose (docs, PR text), follow [`docs/authoring/WRITING.md`](docs/authoring/WRITING.md).
- When writing or editing code comments, follow [`docs/authoring/comments.md`](docs/authoring/comments.md).
- When a PR touches `@rome-os/app-runtime`, `@rome-os/app-web-sdk`, or `@rome-os/ui`, choose the Conventional Commit type by consumer impact. Test-only changes use `test:` and do not bump the package; releasable changes use `feat:` / `fix:` / `feat!:` (or `BREAKING CHANGE:` in the body). release-please publishes them to npm from Conventional Commits, with no per-PR changeset file. Full flow in [`docs/releases.md`](docs/releases.md).
- When running the fullstack local loop, use `pnpm dev:all` — containerized Rome with `tsx --watch`, plus rome-obs, Traefik, and the Rsbuild dev server. `pnpm start` and `pnpm start:web` skip the production-shaped wiring, so reach for them only to debug the host process.
- When changing a file the container does not watch (`package.json`, container env), run `docker compose restart <service>`.
- When doing frontend-only work in `packages/web`, use `pnpm start:web:mock`.
- When iterating on a change, run `pnpm preflight`. It runs Biome, the import rules, the type checks and the unit tests that the branch's changed files reach, in about 5 to 30 seconds.
- When verifying a change, run `pnpm typecheck` on the host, then `pnpm test:unit`, then `pnpm dev:all` and confirm the rome container reaches `Rome started` in `docker logs`. For UI changes, also exercise the feature in the browser — type checks and tests verify code correctness, not feature correctness.
- When adding a runtime dependency, declare it in `packages/core`.
- When bumping `@playwright/test`, re-pin the `layout-invariants` container image in [`.github/workflows/ci.yml`](.github/workflows/ci.yml) to the matching release's digest (`docker buildx imagetools inspect mcr.microsoft.com/playwright:v<version>-noble` prints it). The image ships the browsers, the pin decides the client, and they are separate edits. Check the guard step's parse of `playwright install --dry-run` in the same pass, since it reads a CLI label that upstream can reword. The guard fails readably when the image and the client disagree.
- When accessing the database, go through a repository. Core schema is `packages/core/src/db/schema.ts`, app schemas are `rome_apps/*/db/schema.ts`.
- When changing an API route or event that the iOS app reads (calls in `ios/Rome/Networking`), keep it backward compatible: add fields, never rename or remove them, and never change a field's type. Older app builds stay installed on phones, and the app runs against older instances.
- When adding config, validate it with Zod in `packages/core/src/config.ts` and add it to `packages/core/.env.example`.
- When logging, use `createLogger(component)` from `packages/core/src/logger.ts`.

## Traps

**A shell that already has `node` on the PATH is not the devShell.** The devShell pins the Node major the repo builds against, and `pnpm install` compiles native modules against whichever Node runs it. A tree installed outside the devShell loads only under that same wrong Node. The install, the type check, and the whole suite still pass together on it. Run `nix develop` first. To repair such a tree, run `pnpm rebuild -r`, because `pnpm install` reports it as up to date and changes nothing.

**Imports carry `.js` extensions even for TypeScript files.** The repo is `"type": "module"`. Inside `packages/core`, `@/*` maps to `./src/*`.

**Biome's npm binary does not run on the host.** NixOS cannot execute it, so `pnpm lint` belongs in CI or the dev container. On the host, use the nixpkgs `biome` from the devShell directly.

**A migration that breaks an interface first breaks every consumer that has not migrated yet.** Keep existing interfaces, schemas, and contracts working while new behavior lands alongside them, and sequence the break last or behind a switch.

**A new dev-only branch in a production path ships to production.** Prefer an existing config or env switch, and put seeding and fixtures in setup scripts such as `scripts/dev-up.sh`.

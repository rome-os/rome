// Core also owns integration, E2E and schema checks. Web owns the browser
// suites. Their inputs include files outside their workspace packages, so an
// unknown path or an unavailable diff selects all three areas.

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * Trees each shard reads, longest-prefix-agnostic: a changed path under any
 * listed prefix marks that shard. Native projects have separate workflows.
 */
export const AREA_PATHS = {
  core: [
    "packages/core/",
    // The server reads service icons. Its tests compare social metadata
    // and connection settings against the dashboard.
    "packages/web/public/service-icons/",
    "packages/web/index.html",
    "packages/web/src/lib/page-title.ts",
    "packages/web/src/i18n/locales/",
    // The model selection catalog test imports both dashboard helpers.
    "packages/web/src/lib/model-options.ts",
    "packages/web/src/lib/model-display.ts",
    // The system app's vault action tests start the signer.
    "packages/signer/",
    "packages/channel-test-ui/",
    "packages/rome-node-cli/",
    "packages/rome-node-core/",
    "packages/app-runtime-sdk/",
    "packages/api-types/",
    "packages/lib/",
    "packages/app-template/",
    "rome_apps/",
    "scripts/",
    "lint/",
    "infra/",
  ],
  web: [
    "packages/app-web-sdk/",
    // The dashboard's tests read every app: the first-party fixtures check each
    // app.yaml, and the app token contract walks each app's web bundle and the
    // app template.
    "rome_apps/",
    "packages/app-template/",
    "packages/web/",
    "packages/ui/",
    "packages/web-content/",
    "packages/rome-node-ui/",
    "packages/rome-node-web/",
    "packages/api-types/",
    "packages/app-runtime-sdk/",
    // Every package launches its suite through this wrapper, so a change to it
    // changes how the web suites run even though nothing else in scripts/ does.
    "scripts/test-env.sh",
    // Exercise every job when the mapping itself changes.
    "scripts/ci-changed-areas.mjs",
    "scripts/ci-changed-areas.test.mjs",
  ],
  rest: [
    "packages/lib/",
    "packages/discord-cli/",
    "packages/signer/",
    "packages/rome-node-cli/",
    "packages/rome-node-core/",
    "packages/app-runtime-sdk/",
    "packages/desktop/",
    "packages/desktop-base-web/",
    "packages/api-types/",
    "packages/ui/",
    "packages/web/",
    "packages/app-web-sdk/",
    "packages/app-template/",
    // The token gates compile packages/web/src/globals.css, which pulls these
    // packages' stylesheets into the design system they check.
    "packages/web-content/",
    "packages/rome-node-ui/",
    // The token package's suite regenerates the web palettes, the apps' color
    // files and the ArtiDeck board, and fails when a committed one differs.
    "packages/design-tokens/",
    ".artideck/",
    "rome_apps/",
    "scripts/",
    "infra/",
  ],
};

export const AREAS = Object.keys(AREA_PATHS);

/** Every shard, for the callers that cannot determine what changed. */
export function allAreas() {
  return Object.fromEntries(AREAS.map((area) => [area, true]));
}

/**
 * Maps changed repo-relative paths to the shards that must run. An empty list
 * means the diff could not be narrowed rather than that nothing changed, so it
 * yields every shard.
 */
export function areasForFiles(files) {
  if (files.length === 0) return allAreas();

  const areas = Object.fromEntries(AREAS.map((area) => [area, false]));

  for (const file of files) {
    if (file.startsWith("android/") || file.startsWith("ios/")) continue;

    // A path claimed by no shard is one this mapping has not been taught —
    // a new top-level directory, or a root config every package loads. Run
    // everything until someone classifies it.
    const claimed = AREAS.filter((area) =>
      AREA_PATHS[area].some((prefix) => file.startsWith(prefix)),
    );
    if (claimed.length === 0) return allAreas();

    for (const area of claimed) areas[area] = true;
  }

  return areas;
}

// Keep repository-wide lint for shell scripts, JSON, CLAUDE.md and other
// files that can be checked outside the native build.
function nativeOnly(file) {
  return (
    /^(android|ios)\/(AGENTS|README)\.md$/.test(file) ||
    /^android\/.*\.(kt|kts|java|xml|toml|properties)$/.test(file) ||
    /^ios\/.*\.(swift|xcstrings|plist|pbxproj|xcscheme|xcconfig|entitlements)$/.test(file)
  );
}

export function checksForFiles(files) {
  const areas = areasForFiles(files);
  return {
    ...areas,
    lint: files.length === 0 || !files.every(nativeOnly),
    iosMinimum: !areas.rest && files.some((file) => file.startsWith("ios/")),
  };
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8" });
}

/** Diff the PR merge commit against its base. An empty base selects all checks. */
export function changedFiles(env = process.env) {
  const base = env.CI_BASE;
  if (!base || !/^[0-9a-f]{40}$/.test(base) || /^0+$/.test(base)) return [];
  // The PR event can name an older base than the merge commit's first parent.
  try {
    git(["cat-file", "-e", base + "^{commit}"]);
  } catch {
    git(["fetch", "--no-tags", "--depth=1", "origin", base]);
  }

  // A move across projects affects the old owner as well as the new one.
  return git(["diff", "--no-renames", "--name-only", "-z", base, "HEAD"])
    .split("\0")
    .filter(Boolean);
}

function main() {
  let files;
  try {
    files = changedFiles();
  } catch (error) {
    console.error(`ci-changed-areas: diff failed, running every shard — ${error.message}`);
    files = [];
  }

  console.error(`ci-changed-areas: ${files.length} changed path(s)`);
  for (const [area, run] of Object.entries(checksForFiles(files))) {
    console.error(`ci-changed-areas: ${area}=${run}`);
    console.log(`${area}=${run}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}

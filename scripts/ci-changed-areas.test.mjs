import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  AREA_PATHS,
  AREAS,
  allAreas,
  areasForFiles,
  changedFiles,
  checksForFiles,
} from "./ci-changed-areas.mjs";

/**
 * Repo root, resolved from the module URL. These tests run on whatever node the
 * runner ships, before `setup-node` pins the version the rest of the repo
 * builds against, so they carry no floor beyond ES modules themselves.
 */
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TEST_CONFIGS = [
  "rstest.config.ts",
  "rstest.config.mts",
  "vitest.config.ts",
  "vitest.config.mts",
];

function testRepo(t) {
  const cwd = mkdtempSync(join(tmpdir(), "rome-ci-paths-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "user.name=CI paths test",
        "-c",
        "user.email=ci-paths@example.invalid",
        ...args,
      ],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  git("init", "--quiet");
  git("config", "core.quotePath", "true");
  git("commit", "--quiet", "--allow-empty", "-m", "baseline");
  const moduleUrl = new URL("./ci-changed-areas.mjs", import.meta.url).href;
  const changed = (head, event = "pull_request") =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { changedFiles } from ${JSON.stringify(moduleUrl)};
         process.stdout.write(JSON.stringify(changedFiles()));`,
        ],
        {
          cwd,
          encoding: "utf8",
          env: { ...process.env, GITHUB_EVENT_NAME: event, CI_PR_HEAD: head },
        },
      ),
    );
  return { cwd, git, changed };
}

test("a PR excludes web changes merged into main after the event base", (t) => {
  const { cwd, git, changed } = testRepo(t);
  const base = git("rev-parse", "HEAD").trim();
  const ios = "ios/RomeTests/LiveResyncTests.swift";
  mkdirSync(join(cwd, "ios/RomeTests"), { recursive: true });
  writeFileSync(join(cwd, ios), "// test\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "change iOS");
  const head = git("rev-parse", "HEAD").trim();
  assert.deepEqual(changed(head), []);

  git("checkout", "--quiet", "--detach", base);
  mkdirSync(join(cwd, "packages/web"), { recursive: true });
  writeFileSync(join(cwd, "packages/web/index.ts"), "export {};\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "change web");
  git("merge", "--quiet", "--no-edit", head);

  const files = changed(head);
  assert.deepEqual(files, [ios]);
  assert.equal(checksForFiles(files).web, false);
  assert.deepEqual(changed(base), []);
  assert.deepEqual(changed(head, "push"), []);
});

test("changedFiles preserves quoted names and both sides of a move", (t) => {
  const { cwd, git, changed } = testRepo(t);
  function mergeLatest() {
    const head = git("rev-parse", "HEAD").trim();
    git("checkout", "--quiet", "--detach", "HEAD^");
    git("merge", "--quiet", "--no-ff", "--no-edit", head);
    return changed(head);
  }
  const paths = [
    "packages/web/src/中文.ts",
    "packages/web/src/tab\tname.ts",
    'packages/web/src/quote"name.ts',
    "packages/web/src/line\nname.ts",
    "packages/web/src/space name.ts",
    "packages/web/src/trailing-space.ts ",
  ];
  for (const path of paths) {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "export {};\n");
  }
  git("add", "--", ".");
  git("commit", "--quiet", "-m", "add paths");

  const files = mergeLatest();
  assert.deepEqual(files.sort(), paths.sort());
  assert.deepEqual(areasForFiles(files), { core: false, web: true, rest: true });

  mkdirSync(join(cwd, "android"));
  git("mv", paths[0], "android/Example.kt");
  git("commit", "--quiet", "-m", "move across projects");
  assert.deepEqual(mergeLatest().sort(), ["android/Example.kt", paths[0]]);
  assert.deepEqual(changed("0".repeat(40)), []);
});

test("native source changes leave the pnpm jobs idle", () => {
  const android = [
    "android/app/src/main/java/ChatStore.kt",
    "android/app/src/main/res/values/strings.xml",
    "android/README.md",
    "android/gradle/libs.versions.toml",
  ];
  const idle = { core: false, web: false, rest: false, lint: false, iosMinimum: false };
  assert.deepEqual(checksForFiles(android), idle);
  const ios = "ios/Rome/App.swift";
  assert.deepEqual(checksForFiles([ios]), { ...idle, iosMinimum: true });
  assert.deepEqual(checksForFiles([...android, ios]), { ...idle, iosMinimum: true });
  assert.deepEqual(checksForFiles(["design/colors.json"]), {
    ...idle,
    web: true,
    rest: true,
    lint: true,
  });
  assert.deepEqual(checksForFiles(["ios/Tools/bump-minimum.mjs"]), {
    ...idle,
    lint: true,
    iosMinimum: true,
  });
  for (const file of ["android/build.sh", "android/CLAUDE.md", "android/config.json"]) {
    assert.deepEqual(checksForFiles([file]), { ...idle, lint: true });
  }
});

test("mixed changes keep every affected area and run the iOS minimum check once", () => {
  assert.deepEqual(checksForFiles(["android/app/Main.kt", "packages/web/src/App.tsx"]), {
    core: false,
    web: true,
    rest: true,
    lint: true,
    iosMinimum: false,
  });
  assert.deepEqual(checksForFiles(["ios/Rome/App.swift", "packages/core/src/index.ts"]), {
    core: true,
    web: false,
    rest: false,
    lint: true,
    iosMinimum: true,
  });
  assert.deepEqual(checksForFiles(["ios/Rome/App.swift", "packages/desktop/src/main.ts"]), {
    core: false,
    web: false,
    rest: true,
    lint: true,
    iosMinimum: false,
  });
});

test("shared fixtures and unrecognized paths still run the full workspace", () => {
  for (const file of [
    "tests/fixtures/chat-links.md",
    "tests/fixtures/chat-messages.json",
    "tests/fixtures/transcript-parts.json",
    "tests/fixtures/vault-grants.json",
    "android-extra/Example.kt",
    "pnpm-lock.yaml",
    ".github/workflows/ci.yml",
    "scripts/ci-changed-areas.mjs",
  ]) {
    assert.deepEqual(checksForFiles(["android/app/Main.kt", file]), {
      ...allAreas(),
      lint: true,
      iosMinimum: false,
    });
  }
  assert.deepEqual(checksForFiles([]), { ...allAreas(), lint: true, iosMinimum: false });
});

test("Core also checks the dashboard files the server reads", () => {
  for (const path of [
    "public/service-icons/example.svg",
    "index.html",
    "src/lib/page-title.ts",
    "src/i18n/locales/en/settings.json",
  ]) {
    assert.deepEqual(areasForFiles([`packages/web/${path}`]), allAreas());
  }
});

for (const [file, expected] of [
  ["packages/web/src/lib/model-options.ts", allAreas()],
  ["packages/web/src/lib/model-display.ts", allAreas()],
  ["packages/signer/src/signer.ts", { core: true, web: false, rest: true }],
]) {
  test(`Core covers ${file} alone and alongside native changes`, () => {
    assert.deepEqual(areasForFiles([file]), expected);
    assert.deepEqual(areasForFiles(["ios/Rome/App.swift", file]), expected);
    assert.deepEqual(areasForFiles(["android/app/Main.kt", file]), expected);
  });
}

test("a change confined to core's own package leaves the other shards idle", () => {
  assert.deepEqual(areasForFiles(["packages/core/src/db/schema.ts"]), {
    core: true,
    web: false,
    rest: false,
  });
});

test("a kit change runs the web shard and the token gates that walk the kit", () => {
  assert.deepEqual(areasForFiles(["packages/ui/src/styles.css"]), {
    core: false,
    web: true,
    rest: true,
  });
});

test("an app change runs core, which collects app tests, web, which reads every app, and the gates that walk app bundles", () => {
  assert.deepEqual(areasForFiles(["rome_apps/connector/src/actions/list/index.ts"]), allAreas());
});

test("an app manifest change runs web, whose first-party fixtures check every app.yaml", () => {
  assert.equal(areasForFiles(["rome_apps/dream/app.yaml"]).web, true);
});

test("a shared package fans out to every shard that depends on it", () => {
  assert.deepEqual(areasForFiles(["packages/api-types/src/index.ts"]), allAreas());
});

test("a bundled app template runs core, whose scaffold tests read the real template tree, and web, whose token contract walks it", () => {
  assert.deepEqual(areasForFiles(["packages/app-template/template/README.md"]), allAreas());
});

test("markdown under a claimed tree runs that tree's shards", () => {
  // packages/core/src/profile-memory.test.ts asserts on the contents of the
  // real memory.example/MEMORY.md, so prose there is a test input.
  assert.deepEqual(areasForFiles(["packages/core/memory.example/MEMORY.md"]), {
    core: true,
    web: false,
    rest: false,
  });
});

test("prose in a tree no shard claims runs every shard", () => {
  assert.deepEqual(areasForFiles(["docs/releases.md"]), allAreas());
});

test("a root config no shard claims runs every shard", () => {
  assert.deepEqual(areasForFiles(["pnpm-lock.yaml"]), allAreas());
});

test("an unclassified tree runs every shard rather than skipping on a guess", () => {
  assert.deepEqual(areasForFiles(["some-new-top-level-dir/thing.ts"]), allAreas());
});

test("an empty diff runs every shard, since it means the diff was not narrowed", () => {
  assert.deepEqual(areasForFiles([]), allAreas());
});

test("every declared prefix names a real path, so no rule is dead on a typo", async () => {
  const { existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  const repoRoot = REPO_ROOT;

  for (const area of AREAS) {
    for (const prefix of AREA_PATHS[area]) {
      assert.ok(
        existsSync(join(repoRoot, prefix)),
        `${area} claims ${prefix}, which is not a path in the repo`,
      );
    }
  }
});

// The mapping above is hand-written, and the invariant it carries — a shard
// skips only when the diff reaches no tree it reads — fails silently when it
// drifts. The two tests below derive what the shards actually read from the
// same sources CI runs, so adding a workspace dependency or a scanned tree
// without teaching the mapping fails here instead of skipping live code.

/** Workspace package name to repo-relative directory. */
async function workspacePackages() {
  const { readdirSync, readFileSync, existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  const repoRoot = REPO_ROOT;

  const byName = new Map();
  for (const entry of readdirSync(join(repoRoot, "packages"))) {
    const manifest = join(repoRoot, "packages", entry, "package.json");
    if (!existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest, "utf8"));
    byName.set(pkg.name, { dir: `packages/${entry}/`, pkg });
  }
  return byName;
}

/** Packages the shard runs, including those behind another root script. */
async function shardFilters(shard) {
  const scripts = await shardScriptChain(shard);
  return scripts.flatMap((script) => [...script.matchAll(/--filter\s+(\S+)/g)].map((m) => m[1]));
}

test("each shard's prefixes cover the workspace dependency closure of the packages it runs", async () => {
  const workspace = await workspacePackages();

  for (const shard of AREAS) {
    const seen = new Set();
    const queue = await shardFilters(shard);
    let resolved = 0;

    while (queue.length > 0) {
      const name = queue.shift();
      if (seen.has(name)) continue;
      seen.add(name);

      // Only workspace names are queued transitively, so a name that resolves
      // to nothing came from the shard script and points at no package.
      const entry = workspace.get(name);
      assert.ok(entry, `${shard} filters on ${name}, which is not a workspace package`);
      resolved += 1;

      assert.ok(
        AREA_PATHS[shard].some((prefix) => entry.dir.startsWith(prefix)),
        `${shard} runs ${name} (${entry.dir}) but no prefix covers it`,
      );

      const deps = {
        ...entry.pkg.dependencies,
        ...entry.pkg.devDependencies,
        ...entry.pkg.optionalDependencies,
        ...entry.pkg.peerDependencies,
      };
      for (const dep of Object.keys(deps)) {
        if (workspace.has(dep)) queue.push(dep);
      }
    }

    assert.ok(resolved > 0, `${shard} resolved no packages, so it asserted nothing`);
  }
});

test("the rest shard's prefixes cover every tree the padding-family gates walk", async () => {
  const { relative } = await import("node:path");
  const { repoRoot, scanRoots } = await import("./check-padding-scale.mjs");
  const { fixed, apps } = scanRoots(repoRoot);

  for (const dir of [...fixed, ...apps]) {
    const rel = `${relative(repoRoot, dir)}/`;
    assert.ok(
      AREA_PATHS.rest.some((prefix) => rel.startsWith(prefix)),
      `the padding-family gates scan ${rel} but no rest prefix covers it`,
    );
  }
});

// Keep this check runnable on a bare runner before any npm install.
async function workflowJobs() {
  const { readFileSync } = await import("node:fs");
  const workflow = readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
  return new Map(
    [...workflow.matchAll(/^  ([\w-]+):\n((?:^    .*\n|^\n)*)/gm)].map(([, name, body]) => [
      name,
      body,
    ]),
  );
}

test("main pushes run all workspace checks for Docker releases", async () => {
  const scope = (await workflowJobs()).get("scope");
  assert.match(scope, /^ +CI_PR_HEAD: \$\{\{ github\.event\.pull_request\.head\.sha \}\}$/m);
  assert.match(scope, /^ +fetch-depth: 2$/m);
  const files = changedFiles({ GITHUB_EVENT_NAME: "push", CI_PR_HEAD: "" });
  assert.deepEqual(checksForFiles(files), { ...allAreas(), lint: true, iosMinimum: false });
});

test("the workflow checks the map once and gates each job before setup", async () => {
  const jobs = await workflowJobs();
  const scope = jobs.get("scope");
  assert.match(scope, /^      - run: node --test scripts\/ci-changed-areas.test.mjs$/m);
  assert.match(
    scope,
    /if: steps.areas.outputs.iosMinimum != 'false'\n +run: .*ios\/Tools\/bump-minimum.test.mjs/,
  );
  assert.match(scope, /run: node scripts\/ci-changed-areas.mjs >> "\$GITHUB_OUTPUT"/);

  for (const [key, names] of Object.entries({
    core: ["unit-tests-core", "db-schema", "integration-tests"],
    web: ["unit-tests-web", "layout-shard"],
    rest: ["unit-tests-rest"],
    lint: ["lint"],
  })) {
    assert.ok(scope.includes(`${key}: \${{ steps.areas.outputs.${key} }}`));
    for (const name of names) {
      assert.ok(
        jobs.get(name).includes(`    needs: scope\n    if: needs.scope.outputs.${key} != 'false'`),
        name,
      );
    }
  }
  assert.match(jobs.get("e2e-tests"), /^    needs: integration-tests$/m);
  for (const [name, matrix, key] of [
    ["core-result", "unit-tests-core", "core"],
    ["web-result", "unit-tests-web", "web"],
    ["layout-invariants", "layout-shard", "web"],
  ]) {
    const body = jobs.get(name);
    assert.ok(body.includes(`needs: [scope, ${matrix}]`));
    assert.ok(body.includes(`!cancelled() && needs.scope.outputs.${key} != 'false'`));
    assert.ok(body.includes(`test "\${{ needs.${matrix}.result }}" = success`));
  }
});

/**
 * Trees a shard collects tests from that lie outside the packages it filters
 * on, read off the test runner configs. The core suite's `include` reaches
 * rome_apps, scripts, and infra, so its dependency closure does not describe
 * everything it reads. A shard whose tests all live in its own packages
 * contributes nothing here.
 */
async function extraIncludeRoots(shard) {
  const { readFileSync, existsSync } = await import("node:fs");
  const { join, normalize } = await import("node:path");
  const repoRoot = REPO_ROOT;
  const workspace = await workspacePackages();

  const roots = new Set();
  for (const name of await shardFilters(shard)) {
    const entry = workspace.get(name);
    if (!entry) continue;

    for (const config of TEST_CONFIGS) {
      const path = join(repoRoot, entry.dir, config);
      if (!existsSync(path)) continue;

      const block = readFileSync(path, "utf8").match(/include:\s*\[([^\]]*)\]/);
      if (!block) continue;

      for (const [, glob] of block[1].matchAll(/"([^"]+)"/g)) {
        const root = normalize(join(entry.dir, glob.split("*")[0]));
        if (!root.startsWith(entry.dir)) roots.add(root);
      }
    }
  }
  return [...roots];
}

async function collectedTests(root) {
  const { readdirSync } = await import("node:fs");
  const { join } = await import("node:path");

  const found = [];
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", "dist", "build", "coverage"].includes(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (/\.test\.tsx?$/.test(entry.name)) found.push(path);
    }
  };
  visit(root);
  return found;
}

test("each shard covers package and relative imports from its extra test roots", async () => {
  const { readFileSync, existsSync, statSync } = await import("node:fs");
  const { dirname, join, relative, resolve, sep } = await import("node:path");
  const repoRoot = REPO_ROOT;
  const workspace = await workspacePackages();

  const specifiers = (file) =>
    [...readFileSync(file, "utf8").matchAll(/(?:from\s+|import\()\s*"([^"]+)"/g)].map((m) => m[1]);

  // Relative specifiers carry a `.js` extension for ESM even in TypeScript.
  const resolveLocal = (spec, from) => {
    if (!spec.startsWith(".")) return null;
    const base = resolve(dirname(from), spec.replace(/\.js$/, ""));
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")]) {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    }
    return null;
  };

  let walked = 0;

  for (const shard of AREAS) {
    for (const root of await extraIncludeRoots(shard)) {
      for (const entry of await collectedTests(join(repoRoot, root))) {
        walked += 1;
        const seen = new Set([entry]);
        const queue = [entry];

        while (queue.length > 0) {
          const file = queue.shift();
          for (const spec of specifiers(file)) {
            const owner = [...workspace.entries()].find(
              ([name]) => spec === name || spec.startsWith(`${name}/`),
            );
            if (owner) {
              assert.ok(
                AREA_PATHS[shard].some((prefix) => owner[1].dir.startsWith(prefix)),
                `${relative(repoRoot, entry)} reaches ${owner[0]} (${owner[1].dir}), which no ${shard} prefix covers`,
              );
            }
            const next = resolveLocal(spec, file);
            if (next && !seen.has(next)) {
              const path = relative(repoRoot, next).split(sep).join("/");
              assert.ok(
                AREA_PATHS[shard].some((prefix) => path.startsWith(prefix)),
                `${relative(repoRoot, entry)} reaches ${path}, which no ${shard} prefix covers`,
              );
              seen.add(next);
              queue.push(next);
            }
          }
        }
      }
    }
  }

  assert.ok(walked > 0, "no tests were walked, so this asserted nothing");
});

test("each shard covers the launcher scripts its packages invoke", async () => {
  const workspace = await workspacePackages();

  for (const shard of AREAS) {
    for (const name of await shardFilters(shard)) {
      const entry = workspace.get(name);
      assert.ok(entry, `${shard} filters on ${name}, which is not a workspace package`);

      const script = entry.pkg.scripts?.test ?? entry.pkg.scripts?.["test:unit"] ?? "";
      // Package scripts reach the repo root relatively: `../../scripts/foo.sh`.
      for (const [, path] of script.matchAll(/(?:\.\.\/)*(scripts\/[\w./-]+)/g)) {
        assert.ok(
          AREA_PATHS[shard].some((prefix) => path.startsWith(prefix)),
          `${shard} runs ${name} through ${path}, which no prefix covers`,
        );
      }
    }
  }
});

test("each shard covers the collection roots its test runner configs declare", async () => {
  const { readFileSync, existsSync } = await import("node:fs");
  const { join, normalize } = await import("node:path");
  const repoRoot = REPO_ROOT;
  const workspace = await workspacePackages();

  let checked = 0;

  for (const shard of AREAS) {
    for (const name of await shardFilters(shard)) {
      const entry = workspace.get(name);
      if (!entry) continue;

      for (const config of TEST_CONFIGS) {
        const path = join(repoRoot, entry.dir, config);
        if (!existsSync(path)) continue;

        const block = readFileSync(path, "utf8").match(/include:\s*\[([^\]]*)\]/);
        if (!block) continue;

        for (const [, glob] of block[1].matchAll(/"([^"]+)"/g)) {
          // A glob's fixed prefix is the tree it collects from: everything
          // before the first wildcard, resolved against the package it is
          // declared in.
          const root = `${normalize(join(entry.dir, glob.split("*")[0]))}`;
          assert.ok(
            AREA_PATHS[shard].some((prefix) => root.startsWith(prefix)),
            `${shard} collects tests from ${root} (${entry.dir}${config}) but no prefix covers it`,
          );
          checked += 1;
        }
      }
    }
  }

  assert.ok(checked > 0, "no test include globs were resolved, so this asserted nothing");
});

/** Every root script a shard's chain reaches, following `pnpm <script>` hops. */
async function shardScriptChain(shard) {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const scripts = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).scripts;

  const seen = new Set();
  const queue = [`test:unit:${shard}`];
  const bodies = [];

  while (queue.length > 0) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    assert.ok(scripts[name], `missing root script ${name} in test:unit:${shard}`);
    seen.add(name);
    bodies.push(scripts[name]);

    for (const [, next] of scripts[name].matchAll(/pnpm\s+(test:[\w:-]+)/g)) queue.push(next);
  }

  return bodies;
}

test("Core runs the Docker bundle tests when native and Core changes skip Rest", async () => {
  const files = ["ios/Rome/App.swift", "packages/core/src/app-host/worker-bootstrap.ts"];
  assert.deepEqual(areasForFiles(files), { core: true, web: false, rest: false });
  const [rest] = await shardScriptChain("rest");
  assert.ok(rest.split(" && ").includes("pnpm test:docker-runtime"));
  const core = (await workflowJobs()).get("unit-tests-core");
  assert.match(core, /shard: \[1, 2\]/);
  assert.match(
    core,
    /- if: matrix\.shard == 2 && needs\.scope\.outputs\.rest == 'false'\n +run: pnpm test:docker-runtime/,
  );
});

test("the web matrix runs every suite in the local web command", async () => {
  const [local] = await shardScriptChain("web");
  const web = (await workflowJobs()).get("unit-tests-web").split("\n");
  const commands = web.flatMap(
    (line) => line.match(/^ +(?:- )?run: (pnpm test:[\w:-]+)/)?.[1] ?? [],
  );
  assert.deepEqual(commands, local.split(" && "));
});

test("each shard covers every repo path its script chain names", async () => {
  let checked = 0;

  for (const shard of AREAS) {
    for (const body of await shardScriptChain(shard)) {
      // Path arguments the chain hands to a runner — test globs, gate scripts,
      // the launcher. A glob's fixed prefix is the tree it reaches.
      for (const [, path] of body.matchAll(
        /(?:^|\s)(?:\.\.\/)*((?:scripts|infra|packages|rome_apps)\/[\w./*-]+)/g,
      )) {
        const root = path.split("*")[0];
        assert.ok(
          AREA_PATHS[shard].some((prefix) => root.startsWith(prefix) || prefix.startsWith(root)),
          `${shard} runs ${path}, which no prefix covers`,
        );
        checked += 1;
      }
    }
  }

  assert.ok(checked > 0, "no script paths were resolved, so this asserted nothing");
});

/**
 * Stylesheet the token gates compile, via `loadDesignSystem()` in
 * `scripts/check-utility-tokens.mjs`. Its import list is what drifts as
 * components are added, so the packages it pulls in are derived rather than
 * listed here.
 */
const DESIGN_SYSTEM_ENTRY = "packages/web/src/globals.css";

test("the rest shard covers every workspace package the compiled stylesheet imports", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const workspace = await workspacePackages();

  const css = readFileSync(join(REPO_ROOT, DESIGN_SYSTEM_ENTRY), "utf8");
  const specifiers = [...css.matchAll(/@import\s+"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(specifiers.length > 0, `${DESIGN_SYSTEM_ENTRY} declared no imports`);

  let checked = 0;
  for (const spec of specifiers) {
    const owner = [...workspace.entries()].find(
      ([name]) => spec === name || spec.startsWith(`${name}/`),
    );
    if (!owner) continue;

    assert.ok(
      AREA_PATHS.rest.some((prefix) => owner[1].dir.startsWith(prefix)),
      `the token gates compile ${DESIGN_SYSTEM_ENTRY}, which imports ${owner[0]} (${owner[1].dir}), but no rest prefix covers it`,
    );
    checked += 1;
  }

  assert.ok(checked > 0, "no workspace imports were resolved, so this asserted nothing");
});

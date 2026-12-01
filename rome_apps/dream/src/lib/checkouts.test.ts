import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "@rstest/core";
import {
  type CheckoutOptions,
  type SweepReport,
  assessCheckout,
  describeSweep,
  projectsRoot,
  readCheckout,
  readCheckouts,
  removeCheckout,
  repoMapOf,
  sweepCheckouts,
} from "./checkouts.js";

const DAY_MS = 24 * 60 * 60 * 1000;

let base: string;
let root: string;
let origin: string;
let options: CheckoutOptions;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

function commit(dir: string, file: string, text: string): void {
  writeFileSync(join(dir, file), text);
  git(dir, "add", file);
  git(dir, "commit", "-q", "-m", file);
}

/** A clone of the shared origin at `projects/<rel>`. */
function clone(rel: string): string {
  const dir = join(root, rel);
  mkdirSync(join(dir, ".."), { recursive: true });
  git(base, "clone", "-q", origin, dir);
  return realpathSync(dir);
}

async function assess(path: string, overrides: Partial<CheckoutOptions> = {}) {
  const checkout = await readCheckout(path);
  if (!checkout) throw new Error(`not a checkout: ${path}`);
  return assessCheckout(checkout, await readCheckouts(root), { ...options, ...overrides });
}

beforeAll(() => {
  process.env.GIT_AUTHOR_NAME = "Test";
  process.env.GIT_AUTHOR_EMAIL = "test@example.com";
  process.env.GIT_COMMITTER_NAME = "Test";
  process.env.GIT_COMMITTER_EMAIL = "test@example.com";
});

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "checkouts-")));
  root = join(base, "projects");
  mkdirSync(root);
  origin = join(base, "origin.git");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  const seed = join(base, "seed");
  git(base, "clone", "-q", origin, seed);
  writeFileSync(join(seed, ".gitignore"), "node_modules/\n.env\n");
  git(seed, "add", ".gitignore");
  git(seed, "commit", "-q", "-m", "init");
  git(seed, "push", "-q", "origin", "HEAD:main");
  // Every checkout below is a few seconds old, so assessments run as if four
  // days had passed unless a test says otherwise.
  options = {
    root,
    appsDir: join(root, "apps"),
    now: Date.now() + 4 * DAY_MS,
    processCwds: async () => [],
  };
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("checkouts", () => {
  it("resolves the projects root like core", () => {
    expect(projectsRoot({ ROME_PROJECTS_ROOT: "/x/projects" })).toBe("/x/projects");
    expect(projectsRoot({ ROME_WEBCHAT_PROJECTS_ROOT: "/y" })).toBe("/y");
    expect(projectsRoot({ ROME_PROFILE: "work" })).toMatch(/\.rome\/work\/projects$/);
  });

  it("removes a merged duplicate clone and keeps the last one", async () => {
    const a = clone("proj/a");
    const b = clone("proj/b");
    expect((await readCheckouts(root)).map((c) => c.path)).toEqual([a, b]);

    expect(await assess(b)).toMatchObject({ removable: true, reasons: [] });
    const result = await removeCheckout(b, options);
    expect(result.removed).toBe(true);
    expect(existsSync(b)).toBe(false);

    expect((await assess(a)).reasons).toEqual(["the only checkout of its repository"]);
    expect(await removeCheckout(a, options)).toMatchObject({ removed: false });
    expect(existsSync(a)).toBe(true);
  });

  it("keeps the last clone when its sibling was deleted after the scan", async () => {
    const a = clone("proj/a");
    const b = clone("proj/b");
    const repos = repoMapOf(await readCheckouts(root));
    rmSync(a, { recursive: true, force: true });
    expect(await removeCheckout(b, options, repos)).toEqual({
      removed: false,
      reasons: ["the only checkout of its repository"],
    });
  });

  it("keeps a clone whose commits are on no remote until another checkout has them", async () => {
    const a = clone("proj/a");
    const b = clone("proj/b");
    commit(b, "work.txt", "unpushed");

    expect((await assess(b)).reasons).toEqual([
      expect.stringMatching(/^commits on no remote and in no other checkout: [0-9a-f]{10}$/),
    ]);

    git(a, "fetch", "-q", b, "HEAD:refs/heads/from-b");
    expect((await assess(b)).removable).toBe(true);
  });

  it("keeps a clone with uncommitted work, or ignored files a build does not recreate", async () => {
    clone("proj/a");
    const b = clone("proj/b");

    mkdirSync(join(b, "node_modules/pkg"), { recursive: true });
    writeFileSync(join(b, "node_modules/pkg/index.js"), "");
    expect((await assess(b)).removable).toBe(true);

    writeFileSync(join(b, ".env"), "SECRET=1");
    expect((await assess(b)).reasons).toEqual(["ignored files a build does not recreate: .env"]);
    rmSync(join(b, ".env"));

    writeFileSync(join(b, "notes.md"), "draft");
    expect((await assess(b)).reasons).toEqual(["uncommitted changes (1 paths)"]);
  });

  it("keeps a clone with a stash", async () => {
    clone("proj/a");
    const b = clone("proj/b");
    writeFileSync(join(b, ".gitignore"), "changed\n");
    git(b, "stash", "-q");
    expect((await assess(b)).reasons).toEqual(["has a stash"]);
  });

  it("keeps a checkout that changed recently or that a process works in", async () => {
    clone("proj/a");
    const b = clone("proj/b");
    expect((await assess(b, { now: Date.now() })).reasons).toEqual(["changed in the last 3 days"]);
    expect((await assess(b, { processCwds: async () => [join(b, "src")] })).reasons).toEqual([
      "a running process works inside it",
    ]);
  });

  it("keeps top-level project directories and the apps directory", async () => {
    clone("proj/a");
    const top = clone("top");
    const app = clone("apps/my-app");
    expect((await assess(top)).reasons).toEqual(["a top-level project directory"]);
    expect((await assess(app)).reasons).toEqual(["in the apps directory"]);
  });

  it("removes a worktree and keeps its branch in the main checkout", async () => {
    const a = clone("proj/a");
    const wt = join(root, "proj/wt");
    git(a, "worktree", "add", "-q", "-b", "review", wt);
    commit(wt, "review.txt", "done");
    mkdirSync(join(wt, "node_modules"));
    writeFileSync(join(wt, "node_modules/x.js"), "");

    expect((await assess(a)).reasons).toEqual(["other worktrees depend on it"]);
    expect(await assess(wt)).toMatchObject({ removable: true });

    expect((await removeCheckout(wt, options)).removed).toBe(true);
    expect(existsSync(wt)).toBe(false);
    expect(git(a, "branch", "--list", "review")).toContain("review");
    expect(git(a, "worktree", "list")).not.toContain("proj/wt");
  });

  it("keeps a worktree whose detached HEAD no branch holds", async () => {
    const a = clone("proj/a");
    const wt = join(root, "proj/wt");
    git(a, "worktree", "add", "-q", "--detach", wt);
    commit(wt, "loose.txt", "detached work");
    expect((await assess(wt)).reasons).toEqual(["a detached HEAD that no branch holds"]);
  });

  it("refuses a path that is not the top of a checkout", async () => {
    clone("proj/a");
    const b = clone("proj/b");
    mkdirSync(join(b, "src"));
    expect(await removeCheckout(join(b, "src"), options)).toEqual({
      removed: false,
      reasons: ["not the top of a git checkout"],
    });
    expect(await removeCheckout("proj/b", options)).toEqual({
      removed: false,
      reasons: ["the path is not absolute"],
    });
  });
});

describe("sweepCheckouts", () => {
  const GB = 1024 ** 3;
  const disk = (freeGB: number) => async () => ({ totalBytes: 100 * GB, freeBytes: freeGB * GB });

  it("removes spare checkouts, keeps one per repository and the ones with work", async () => {
    const a = clone("proj/a");
    const b = clone("proj/b");
    const c = clone("proj/c");
    writeFileSync(join(c, "draft.md"), "work in progress");
    const wt = join(root, "proj/wt");
    git(a, "worktree", "add", "-q", "-b", "review", wt);

    const prune = async () => ["npm"];
    const report = await sweepCheckouts(options, { prune, readDisk: disk(50) });

    // a has a worktree and c has a draft, so b goes. Removing b leaves a and c,
    // and the worktree's commits stay in a.
    expect(report.removed.map((entry) => entry.path).sort()).toEqual([b, wt].sort());
    expect(report).toMatchObject({ kept: 2, cachesPruned: [] });
    expect(existsSync(a) && existsSync(c)).toBe(true);
    expect(existsSync(b) || existsSync(wt)).toBe(false);
  });

  it("never removes the last checkout of a repository, even when every one looks spare", async () => {
    clone("proj/a");
    clone("proj/b");
    clone("proj/c");
    const report = await sweepCheckouts(options, { prune: async () => [], readDisk: disk(50) });
    expect(report.removed).toHaveLength(2);
    expect(await readCheckouts(root)).toHaveLength(1);
  });

  it("prunes package caches only while the disk stays low", async () => {
    let pruned = 0;
    const prune = async () => {
      pruned++;
      return ["pnpm", "npm"];
    };
    expect((await sweepCheckouts(options, { prune, readDisk: disk(30) })).cachesPruned).toEqual([]);
    expect((await sweepCheckouts(options, { prune, readDisk: disk(10) })).cachesPruned).toEqual([
      "pnpm",
      "npm",
    ]);
    expect(pruned).toBe(1);
  });

  it("describes a sweep in one sentence, and says nothing when nothing happened on a roomy disk", () => {
    const report = (over: Partial<SweepReport>): SweepReport => ({
      removed: [],
      freedBytes: 0,
      kept: 3,
      cachesPruned: [],
      disk: { totalBytes: 100 * GB, freeBytes: 50 * GB },
      ...over,
    });
    expect(describeSweep(report({}))).toBeNull();
    expect(
      describeSweep(
        report({
          removed: [
            { path: "/p/a", freedBytes: 2 * GB },
            { path: "/p/b", freedBytes: GB },
          ],
          freedBytes: 3 * GB,
        }),
      ),
    ).toBe("Removed 2 spare git checkouts, freeing 3.0 GB. 50.0 GB of 100.0 GB is free.");
    expect(
      describeSweep(
        report({ cachesPruned: ["pnpm"], disk: { totalBytes: 100 * GB, freeBytes: 12 * GB } }),
      ),
    ).toBe(
      "No git checkout could be removed without losing work. Pruned the pnpm caches because the disk was low. 12.0 GB of 100.0 GB is free.",
    );
  });
});

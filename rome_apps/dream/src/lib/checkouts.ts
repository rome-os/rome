/**
 * Git checkouts under the project directories, and whether one can be removed
 * without losing anything.
 *
 * Agents clone repositories and add worktrees as they work, and nothing
 * removes them afterwards. The practice agent lists them with
 * `dream:list_checkouts` and removes the ones this module clears with
 * `dream:remove_checkout`. Removal is decided here, in code, and checked again
 * just before it happens, so it never rests on the agent's judgment alone.
 */
import { execFile } from "node:child_process";
import { lstat, readdir, readlink, realpath, rm, stat, statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Core's projects root (`getProjectsRoot`), which an app cannot import. */
export function projectsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = (env.ROME_PROJECTS_ROOT || env.ROME_WEBCHAT_PROJECTS_ROOT)?.trim();
  if (configured) return resolve(configured.replace(/^~(?=$|\/)/, homedir()));
  return join(homedir(), ".rome", env.ROME_PROFILE || "default", "projects");
}

/** A checkout untouched for less than this may still be in use. */
export const QUIET_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Directories whose ignored contents a build or an install recreates. A
 * checkout whose ignored files all sit under one of these, or match
 * `REGENERABLE_FILE`, loses nothing when removed. Any other ignored file, such
 * as `.env` or a data output, keeps the checkout.
 */
const REGENERABLE_DIRS = new Set([
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".nox",
  ".eggs",
  "dist",
  "build",
  "target",
  ".next",
  ".nuxt",
  ".turbo",
  ".parcel-cache",
  ".cache",
  "coverage",
  ".gradle",
  ".ipynb_checkpoints",
]);
const REGENERABLE_FILE = /(?:\.pyc|\.pyo|\.tsbuildinfo|\.DS_Store|\.coverage)$|\.egg-info(?:\/|$)/;

/** Directories the walk never enters: dependency trees hold no checkouts worth listing. */
const SKIP_WALK = new Set(["node_modules", ".venv", "venv", "__pycache__", ".git"]);
const MAX_WALK_DEPTH = 8;
const MAX_WALK_DIRS = 200_000;

export interface Checkout {
  path: string;
  /** `worktree` is a linked `git worktree`, whose commits live in another checkout's repository. */
  kind: "clone" | "worktree";
  /** The repository's root commit, shared by every clone and worktree of it. Null for a repository with no commits. */
  repo: string | null;
  /** The origin URL with any credentials removed, for display. */
  origin: string | null;
  branch: string | null;
  head: string | null;
}

export interface Assessment {
  removable: boolean;
  /** Why the checkout stays. Empty when it is removable. */
  reasons: string[];
  /** Newest sign of use: the index, HEAD's reflog, the directory, or an ignored entry such as `node_modules`. */
  lastChangedAt: Date;
}

export interface CheckoutOptions {
  /** The project directories. Only checkouts below a top-level project directory can be removed. */
  root: string;
  /** The guardian's apps directory, whose sources install apps and are never removed. */
  appsDir: string;
  now?: number;
  /** Working directories of running processes. Defaults to reading `/proc`. */
  processCwds?: () => Promise<string[]>;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-c", "core.quotePath=false", ...args], {
    cwd,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout;
}

async function gitOrNull(cwd: string, args: string[]): Promise<string | null> {
  try {
    return (await git(cwd, args)).trim();
  } catch {
    return null;
  }
}

function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Every directory under `root` that holds a `.git`, nested ones included. */
export async function findCheckoutPaths(root: string): Promise<string[]> {
  const found: string[] = [];
  let visited = 0;
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_WALK_DEPTH || visited >= MAX_WALK_DIRS) return;
    visited++;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    if (entries.some((entry) => entry.name === ".git")) found.push(dir);
    for (const entry of entries) {
      if (entry.isDirectory() && !SKIP_WALK.has(entry.name)) {
        await walk(join(dir, entry.name), depth + 1);
      }
    }
  }
  await walk(resolve(root), 0);
  return found.sort();
}

/** The checkout at `path`, or null when it is not the top of a working tree. */
export async function readCheckout(path: string): Promise<Checkout | null> {
  const top = await gitOrNull(path, ["rev-parse", "--show-toplevel"]);
  if (!top) return null;
  const [realTop, realPath] = await Promise.all([realpath(top), realpath(path)]);
  if (realTop !== realPath) return null;
  const gitEntry = await lstat(join(path, ".git"));
  const roots = await gitOrNull(path, ["rev-list", "--max-parents=0", "HEAD"]);
  const origin = await gitOrNull(path, ["config", "--get", "remote.origin.url"]);
  return {
    path: realPath,
    kind: gitEntry.isFile() ? "worktree" : "clone",
    repo: roots ? (roots.split("\n").sort()[0] ?? null) : null,
    origin: origin ? origin.replace(/\/\/[^/@]*@/, "//") : null,
    branch: await gitOrNull(path, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    head: await gitOrNull(path, ["rev-parse", "--verify", "--quiet", "HEAD"]),
  };
}

/** How long a scan's path-to-repository map spares `removeCheckout` a fresh walk. */
const SCAN_REUSE_MS = 15 * 60 * 1000;

/**
 * The last full scan of each root. A removal reads only the cached paths of
 * its own repository again, from disk. That stays safe: a sibling deleted
 * since the scan drops out on that read, and one created since is not
 * counted, which can only keep a checkout, never remove one.
 */
const scans = new Map<string, { at: number; repos: Map<string, string | null> }>();

export async function readCheckouts(root: string): Promise<Checkout[]> {
  const checkouts: Checkout[] = [];
  for (const path of await findCheckoutPaths(root)) {
    const checkout = await readCheckout(path);
    if (checkout) checkouts.push(checkout);
  }
  scans.set(resolve(root), {
    at: Date.now(),
    repos: new Map(checkouts.map((checkout) => [checkout.path, checkout.repo])),
  });
  return checkouts;
}

/** `checkout` and the other checkouts of its repository, each read from disk now. */
async function siblingsOf(checkout: Checkout, root: string): Promise<Checkout[]> {
  const scan = scans.get(resolve(root));
  if (!scan || Date.now() - scan.at > SCAN_REUSE_MS) {
    const all = await readCheckouts(root);
    return all.some((other) => other.path === checkout.path) ? all : [...all, checkout];
  }
  const siblings = [checkout];
  for (const [path, repo] of scan.repos) {
    if (path === checkout.path || repo !== checkout.repo) continue;
    const other = await readCheckout(path).catch(() => null);
    if (other && other.repo === checkout.repo) siblings.push(other);
  }
  return siblings;
}

async function procCwds(): Promise<string[]> {
  const pids = await readdir("/proc").catch(() => [] as string[]);
  const cwds = await Promise.all(
    pids
      .filter((pid) => /^\d+$/.test(pid))
      .map((pid) => readlink(`/proc/${pid}/cwd`).catch(() => null)),
  );
  return cwds.filter((cwd): cwd is string => cwd !== null);
}

async function mtime(path: string): Promise<number> {
  return (await stat(path).catch(() => null))?.mtimeMs ?? 0;
}

function isRegenerable(path: string): boolean {
  const clean = path.replace(/\/$/, "");
  return (
    clean.split("/").some((segment) => REGENERABLE_DIRS.has(segment)) ||
    REGENERABLE_FILE.test(clean)
  );
}

/** Whether some ref other than HEAD, in the repository at `cwd`, contains `sha`. */
async function refContains(cwd: string, sha: string, refs: string[]): Promise<boolean> {
  const out = await gitOrNull(cwd, ["for-each-ref", "--count=1", `--contains=${sha}`, ...refs]);
  return out !== null && out !== "";
}

/**
 * Whether `checkout` can be removed without losing anything, judged against
 * the other checkouts. Removable means all of:
 *
 * - it sits below a top-level project directory, outside the apps directory;
 * - another checkout of the same repository stays (for a worktree, its main checkout);
 * - no tracked file is modified and no file is untracked;
 * - every ignored file is one a build or an install recreates;
 * - it has no submodules, no stash, and no linked worktrees of its own;
 * - every branch tip and HEAD is on a remote or in a checkout that stays;
 * - nothing changed in it for `QUIET_DAYS`, and no process works inside it.
 */
export async function assessCheckout(
  checkout: Checkout,
  all: Checkout[],
  options: CheckoutOptions,
): Promise<Assessment> {
  const now = options.now ?? Date.now();
  const { path } = checkout;
  const reasons: string[] = [];
  const root = await realpath(options.root).catch(() => resolve(options.root));
  const appsDir = await realpath(options.appsDir).catch(() => resolve(options.appsDir));

  const rel = relative(root, path);
  if (!inside(root, path)) reasons.push("outside the project directories");
  else if (!rel.includes(sep)) reasons.push("a top-level project directory");
  if (path === appsDir || inside(appsDir, path)) reasons.push("in the apps directory");

  const others = all.filter((other) => other.path !== path && other.repo === checkout.repo);
  if (checkout.repo === null) reasons.push("a repository with no commits");
  // A worktree's commits live in its main checkout, which stays: a clone with
  // linked worktrees is never removable.
  else if (others.length === 0 && checkout.kind === "clone") {
    reasons.push("the only checkout of its repository");
  }

  const status = await gitOrNull(path, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (status === null) reasons.push("git status failed");
  else if (status !== "") reasons.push(`uncommitted changes (${status.split("\n").length} paths)`);

  const ignored = (
    (await gitOrNull(path, [
      "status",
      "--porcelain=v1",
      "--ignored=traditional",
      "--untracked-files=normal",
    ])) ?? ""
  )
    .split("\n")
    .filter((line) => line.startsWith("!! "))
    .map((line) => line.slice(3));
  const kept = ignored.filter((entry) => !isRegenerable(entry));
  if (kept.length > 0) {
    reasons.push(
      `ignored files a build does not recreate: ${kept.slice(0, 3).join(", ")}${kept.length > 3 ? ", …" : ""}`,
    );
  }

  if (await lstat(join(path, ".gitmodules")).catch(() => null)) reasons.push("has submodules");

  if (checkout.kind === "clone") {
    if ((await gitOrNull(path, ["rev-parse", "--verify", "--quiet", "refs/stash"])) !== null) {
      reasons.push("has a stash");
    }
    const worktrees = ((await gitOrNull(path, ["worktree", "list", "--porcelain"])) ?? "")
      .split("\n\n")
      .filter((block) => block.startsWith("worktree ") && !/^prunable/m.test(block));
    if (worktrees.length > 1) {
      reasons.push("other worktrees depend on it");
    }
    // A clone's commits go with it, so each branch tip and HEAD must be on one
    // of its remotes or in a checkout that stays. Tags are left out: checking
    // each one costs a history walk, and a repository can carry thousands.
    const tips = new Set(
      ((await gitOrNull(path, ["for-each-ref", "--format=%(objectname)", "refs/heads"])) ?? "")
        .split("\n")
        .filter(Boolean),
    );
    if (checkout.head) tips.add(checkout.head);
    const unsaved: string[] = [];
    for (const sha of tips) {
      if (await refContains(path, sha, ["refs/remotes"])) continue;
      let elsewhere = false;
      for (const other of others) {
        if (await refContains(other.path, sha, ["refs/heads", "refs/remotes", "refs/tags"])) {
          elsewhere = true;
          break;
        }
      }
      if (!elsewhere) unsaved.push(sha.slice(0, 10));
    }
    if (unsaved.length > 0)
      reasons.push(`commits on no remote and in no other checkout: ${unsaved.join(", ")}`);
  } else if (
    checkout.head &&
    !(await refContains(path, checkout.head, ["refs/heads", "refs/remotes", "refs/tags"]))
  ) {
    // A worktree's branch and commits stay in the shared repository. Only a
    // detached HEAD that no ref holds would be lost.
    reasons.push("a detached HEAD that no branch holds");
  }

  const indexPath = await gitOrNull(path, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "index",
  ]);
  const reflogAt =
    Number((await gitOrNull(path, ["log", "-g", "-1", "--format=%ct", "HEAD"])) ?? 0) * 1000;
  const ignoredTimes = await Promise.all(ignored.map((entry) => mtime(join(path, entry))));
  const lastChanged = Math.max(
    reflogAt,
    await mtime(path),
    indexPath ? await mtime(indexPath) : 0,
    ...ignoredTimes,
  );
  if (now - lastChanged < QUIET_DAYS * DAY_MS)
    reasons.push(`changed in the last ${QUIET_DAYS} days`);

  const cwds = await (options.processCwds ?? procCwds)();
  if (cwds.some((cwd) => cwd === path || inside(path, cwd)))
    reasons.push("a running process works inside it");

  return { removable: reasons.length === 0, reasons, lastChangedAt: new Date(lastChanged) };
}

/** Disk use of `path` in bytes, counting each hard link once. Null when `du` fails. */
export async function sizeOf(path: string): Promise<number | null> {
  try {
    const { stdout } = await run("du", ["-sk", path], { maxBuffer: 1024 * 1024 });
    const kib = Number(stdout.split("\t")[0]);
    return Number.isFinite(kib) ? kib * 1024 : null;
  } catch {
    return null;
  }
}

export async function diskOf(
  path: string,
): Promise<{ totalBytes: number; freeBytes: number } | null> {
  try {
    const stats = await statfs(path);
    return { totalBytes: stats.blocks * stats.bsize, freeBytes: stats.bavail * stats.bsize };
  } catch {
    return null;
  }
}

/**
 * Removes the checkout at `path` after assessing it again. A worktree goes
 * through `git worktree remove`, which keeps its branch in the shared
 * repository. Never removes a checkout the assessment keeps.
 */
export async function removeCheckout(
  path: string,
  options: CheckoutOptions,
): Promise<{ removed: true; freedBytes: number | null } | { removed: false; reasons: string[] }> {
  if (!isAbsolute(path)) return { removed: false, reasons: ["the path is not absolute"] };
  const checkout = await readCheckout(path).catch(() => null);
  if (!checkout) return { removed: false, reasons: ["not the top of a git checkout"] };
  const assessment = await assessCheckout(
    checkout,
    await siblingsOf(checkout, options.root),
    options,
  );
  if (!assessment.removable) return { removed: false, reasons: assessment.reasons };
  const freedBytes = await sizeOf(checkout.path);
  if (checkout.kind === "worktree") {
    await git(checkout.path, ["worktree", "remove", checkout.path]);
  } else {
    await rm(checkout.path, { recursive: true, force: true });
  }
  scans.get(resolve(options.root))?.repos.delete(checkout.path);
  return { removed: true, freedBytes };
}

/** Overrides for the checkout actions. Tests point them at a temp dir. */
export interface CheckoutDeps {
  projectsRoot?: string;
  appsDir?: string;
  now?: number;
  processCwds?: () => Promise<string[]>;
}

export function checkoutOptions(deps: CheckoutDeps, appsDir: string): CheckoutOptions {
  return {
    root: deps.projectsRoot ?? projectsRoot(),
    appsDir: deps.appsDir ?? appsDir,
    ...(deps.now !== undefined ? { now: deps.now } : {}),
    ...(deps.processCwds ? { processCwds: deps.processCwds } : {}),
  };
}

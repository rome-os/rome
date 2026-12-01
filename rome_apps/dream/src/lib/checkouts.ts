/**
 * Git checkouts under the project directories, and whether one can be removed
 * without losing anything.
 *
 * Agents clone repositories and add worktrees as they work, and nothing
 * removes them afterwards. Each dream ends with `sweepCheckouts`, which removes
 * the ones `assessCheckout` clears. Every rule is checked here, and checked
 * again just before each removal. A review can then keep a cleared checkout,
 * such as one the guardian asked to keep, but never adds one.
 */
import { execFile } from "node:child_process";
import { lstat, readFile, readdir, readlink, realpath, rm, stat, statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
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
  /** Object directories that repositories under `root` borrow. Defaults to `findBorrowedObjects(root)`. */
  borrowed?: string[] | null;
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

export async function readCheckouts(root: string): Promise<Checkout[]> {
  const checkouts: Checkout[] = [];
  for (const path of await findCheckoutPaths(root)) {
    const checkout = await readCheckout(path);
    if (checkout) checkouts.push(checkout);
  }
  return checkouts;
}

/** A scan's checkout paths and the repository each belongs to. */
export type RepoMap = Map<string, string | null>;

export function repoMapOf(checkouts: Checkout[]): RepoMap {
  return new Map(checkouts.map((checkout) => [checkout.path, checkout.repo]));
}

/**
 * `checkout` and the other checkouts of its repository in `repos`, each read
 * from disk now. That keeps a stale map safe: a sibling deleted since the scan
 * drops out on that read, and one created since is not counted, which can only
 * keep a checkout, never remove one.
 */
async function siblingsOf(checkout: Checkout, repos: RepoMap): Promise<Checkout[]> {
  const siblings = [checkout];
  for (const [path, repo] of repos) {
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
 * Whether a remote with this URL keeps commits after the sweep: a network
 * remote, or a local repository outside the project directories. A local path
 * inside them can be a checkout this sweep removes.
 */
async function isDurableRemote(url: string, root: string): Promise<boolean> {
  if (/^file:\/\//i.test(url)) url = decodeURIComponent(url.slice("file://".length));
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url) || /^[^/]+:/.test(url)) return true;
  if (!isAbsolute(url)) return false;
  const real = await realpath(url).catch(() => null);
  return real !== null && real !== root && !inside(root, real);
}

/**
 * The commits at the tips of a clone's refs and HEAD that no durable remote
 * holds: everything removing the clone could lose, unless another checkout
 * has it. Tags, notes and local remotes count; one history walk covers them.
 * Null when git cannot tell.
 */
async function unsavedTips(
  path: string,
  head: string | null,
  root: string,
): Promise<string[] | null> {
  const durable: string[] = [];
  for (const name of ((await gitOrNull(path, ["remote"])) ?? "").split("\n").filter(Boolean)) {
    const url = await gitOrNull(path, ["config", "--get", `remote.${name}.url`]);
    if (url && (await isDurableRemote(url, root))) durable.push(name);
  }
  const unsaved = await gitOrNull(path, [
    "rev-list",
    // A stash keeps the checkout on its own, with a clearer reason.
    "--exclude=refs/stash",
    "--all",
    ...(head ? ["HEAD"] : []),
    "--not",
    ...durable.map((name) => `--remotes=${name}`),
  ]);
  if (unsaved === null) return null;
  if (unsaved === "") return [];
  const commits = new Set(unsaved.split("\n"));
  // `--no-walk` lists the commit each ref points at, peeling tags of tags.
  const refs = await gitOrNull(path, [
    "rev-list",
    "--no-walk",
    "--exclude=refs/stash",
    "--all",
    ...(head ? ["HEAD"] : []),
  ]);
  if (refs === null) return null;
  return [...new Set(refs.split("\n").filter((sha) => commits.has(sha)))];
}

/**
 * Every object directory a repository under `root` borrows through
 * `objects/info/alternates` (`git clone --shared` or `--reference`). The walk
 * enters every directory, since a borrower can sit where checkout discovery
 * does not look, such as under `node_modules`. Null when the walk fails.
 */
export async function findBorrowedObjects(root: string): Promise<string[] | null> {
  const files = await run("find", [root, "-path", "*/objects/info/alternates", "-type", "f"], {
    maxBuffer: 16 * 1024 * 1024,
  })
    .then(({ stdout }) => stdout.split("\n").filter(Boolean))
    .catch(() => null);
  if (files === null) return null;
  const borrowed: string[] = [];
  for (const file of files) {
    const objects = dirname(dirname(file));
    const text = await readFile(file, "utf8").catch(() => "");
    for (const line of text.split("\n").map((entry) => entry.trim())) {
      if (!line || line.startsWith("#")) continue;
      borrowed.push(await realpath(resolve(objects, line)).catch(() => resolve(objects, line)));
    }
  }
  return borrowed;
}

/**
 * Whether removing `path` would take something another repository needs: a
 * repository nested inside it, such as a clone or a bare repository under an
 * ignored `build/`, or objects another repository borrows.
 */
async function dependents(path: string, borrowed: string[] | null): Promise<string | null> {
  const found = await run(
    "find",
    // biome-ignore format: one find expression
    [path, "-mindepth", "1", "-path", join(path, ".git"), "-prune",
      "-o", "-name", ".git", "-print", "-prune",
      "-o", "-type", "f", "-name", "HEAD", "-print"],
    { maxBuffer: 16 * 1024 * 1024 },
  )
    .then(({ stdout }) => stdout.split("\n").filter(Boolean))
    .catch(() => null);
  if (found === null) return "could not look inside it";
  for (const entry of found) {
    if (basename(entry) === ".git") return "another repository is inside it";
    // A bare repository: HEAD next to objects/ and refs/.
    const dir = dirname(entry);
    const [objects, refs] = await Promise.all([
      stat(join(dir, "objects")).catch(() => null),
      stat(join(dir, "refs")).catch(() => null),
    ]);
    if (objects?.isDirectory() && refs?.isDirectory()) return "another repository is inside it";
  }
  if (borrowed === null) return "could not tell whether another repository borrows its objects";
  if (borrowed.some((target) => target === path || inside(path, target))) {
    return "another repository borrows its objects";
  }
  return null;
}

/**
 * Whether `checkout` can be removed without losing anything, judged against
 * the other checkouts. Removable means all of:
 *
 * - it sits below a top-level project directory, outside the apps directory;
 * - another checkout of the same repository stays (for a worktree, its main checkout);
 * - no tracked file is modified, none is hidden from status, and no file is untracked;
 * - every ignored file is one a build or an install recreates;
 * - it has no submodules, no stash, and no linked worktrees of its own;
 * - every ref and HEAD is on a durable remote or in a checkout that stays;
 * - nothing changed in it for `QUIET_DAYS`, and no process works inside it;
 * - no repository sits inside it, and no repository borrows its objects.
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
  // `git status` does not see edits to files marked assume-unchanged (a
  // lowercase tag) or skip-worktree (`S`).
  const flagged = await gitOrNull(path, ["ls-files", "-v"]);
  if (flagged === null || /^(?:[a-z]|S) /m.test(flagged)) {
    reasons.push("files hidden from git status");
  }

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
    // A clone's commits go with it, so every ref and HEAD must be on a remote
    // that outlives the sweep, or held by a ref of a checkout that stays. That
    // checkout's own assessment protects all its refs in turn, so a commit
    // cannot be handed from one removal to the next and lost.
    const unsaved = await unsavedTips(path, checkout.head, root);
    if (unsaved === null) reasons.push("could not read its history");
    else {
      const missing: string[] = [];
      for (const sha of unsaved) {
        let elsewhere = false;
        for (const other of others) {
          if (await refContains(other.path, sha, [])) {
            elsewhere = true;
            break;
          }
        }
        if (!elsewhere) missing.push(sha.slice(0, 10));
      }
      if (missing.length > 0)
        reasons.push(`commits on no remote and in no other checkout: ${missing.join(", ")}`);
    }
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

  // Walks the whole tree, so only a checkout that passed everything else pays for it.
  if (reasons.length === 0) {
    const borrowed =
      options.borrowed === undefined ? await findBorrowedObjects(root) : options.borrowed;
    const dependent = await dependents(path, borrowed);
    if (dependent) reasons.push(dependent);
  }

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
 * Removes the checkout at `path` after assessing it against the other
 * checkouts of its repository in `repos`, or in a fresh scan when omitted. A
 * worktree goes through `git worktree remove`, which keeps its branch in the
 * shared repository. Never removes a checkout the assessment keeps. Deletes
 * the removed path from `repos`.
 */
export async function removeCheckout(
  path: string,
  options: CheckoutOptions,
  repos?: RepoMap,
): Promise<{ removed: true; freedBytes: number | null } | { removed: false; reasons: string[] }> {
  if (!isAbsolute(path)) return { removed: false, reasons: ["the path is not absolute"] };
  const checkout = await readCheckout(path).catch(() => null);
  if (!checkout) return { removed: false, reasons: ["not the top of a git checkout"] };
  const map = repos ?? repoMapOf(await readCheckouts(options.root));
  const assessment = await assessCheckout(checkout, await siblingsOf(checkout, map), options);
  if (!assessment.removable) return { removed: false, reasons: assessment.reasons };
  const freedBytes = await sizeOf(checkout.path);
  if (checkout.kind === "worktree") {
    await git(checkout.path, ["worktree", "remove", checkout.path]);
  } else {
    await rm(checkout.path, { recursive: true, force: true });
  }
  map.delete(checkout.path);
  return { removed: true, freedBytes };
}

/** Below this share of free disk, a sweep also prunes the package caches. */
export const LOW_DISK_FRACTION = 0.2;

/** Package caches each manager can empty without touching an installed tree. */
const CACHE_PRUNES: Array<{ name: string; command: string; args: string[] }> = [
  { name: "pnpm", command: "pnpm", args: ["store", "prune"] },
  { name: "npm", command: "npm", args: ["cache", "clean", "--force"] },
  { name: "pip", command: "python3", args: ["-m", "pip", "cache", "purge"] },
];

/** Runs each cache prune whose tool is installed. Returns the names that succeeded. */
export async function pruneCaches(): Promise<string[]> {
  const pruned: string[] = [];
  for (const { name, command, args } of CACHE_PRUNES) {
    try {
      await run(command, args, { cwd: homedir(), timeout: 10 * 60 * 1000 });
      pruned.push(name);
    } catch {
      // A missing tool or a failed prune leaves that cache as it was.
    }
  }
  return pruned;
}

/** A checkout the sweep may remove, as a reviewer sees it. */
export interface Candidate {
  path: string;
  origin: string | null;
  branch: string | null;
  lastChangedAt: Date;
}

/**
 * Looks over the checkouts the rules cleared and names the ones to keep, with
 * a reason each. It can only keep: a path that is not a candidate is ignored.
 * Null when the review did not finish, and then nothing is removed.
 */
export type CandidateReview = (candidates: Candidate[]) => Promise<Map<string, string> | null>;

/** What a sweep runs besides git. Tests replace them. */
export interface SweepTools {
  prune?: () => Promise<string[]>;
  readDisk?: typeof diskOf;
  review?: CandidateReview;
}

export interface SweepReport {
  removed: Array<{ path: string; freedBytes: number | null }>;
  freedBytes: number;
  /** Checkouts the sweep found and kept. */
  kept: number;
  /** Candidates the review kept, with its reason. */
  vetoed: Array<{ path: string; reason: string }>;
  /** True when a review was asked for and did not finish, so nothing was removed. */
  reviewFailed: boolean;
  /** Caches pruned because the disk stayed low after the removals. */
  cachesPruned: string[];
  disk: { totalBytes: number; freeBytes: number } | null;
}

/** The repository name in an origin URL, such as `rome` for `.../rome-os/rome.git`. */
function repoName(origin: string | null): string | null {
  return (
    origin
      ?.replace(/\/+$/, "")
      .split(/[/:]/)
      .pop()
      ?.replace(/\.git$/, "") || null
  );
}

/**
 * Removal order. The last checkout of a repository always stays, so the one
 * tried last is the one kept: a checkout named after its repository (the
 * usual clone that memory and skills point at), then the most recently used.
 */
function removalOrder(a: Candidate, b: Candidate): number {
  const canonical = (c: Candidate) => (c.path.split(sep).pop() === repoName(c.origin) ? 1 : 0);
  return canonical(a) - canonical(b) || a.lastChangedAt.getTime() - b.lastChangedAt.getTime();
}

/**
 * Removes every checkout under `options.root` that `assessCheckout` clears and
 * the review, when given, does not keep. Then prunes the package caches when
 * less than `LOW_DISK_FRACTION` of the disk is free. A removal can make a
 * checkout's siblings keepers, so each one is assessed again just before it
 * goes. One that a removal would make removable, such as a clone whose last
 * worktree went, waits for the next sweep.
 */
export async function sweepCheckouts(
  options: CheckoutOptions,
  { prune = pruneCaches, readDisk = diskOf, review }: SweepTools = {},
): Promise<SweepReport> {
  const checkouts = await readCheckouts(options.root);
  const repos = repoMapOf(checkouts);
  // One walk for the first pass instead of one per checkout. Removals walk
  // again after the review, which can take minutes.
  const walk = async () =>
    options.borrowed === undefined ? await findBorrowedObjects(options.root) : options.borrowed;
  const candidates: Candidate[] = [];
  const firstPass = { ...options, borrowed: await walk() };
  for (const checkout of checkouts) {
    const assessment = await assessCheckout(checkout, checkouts, firstPass);
    if (!assessment.removable) continue;
    const { path, origin, branch } = checkout;
    candidates.push({ path, origin, branch, lastChangedAt: assessment.lastChangedAt });
  }
  candidates.sort(removalOrder);

  let keep = new Map<string, string>();
  let reviewFailed = false;
  if (review && candidates.length > 0) {
    const verdict = await review(candidates).catch(() => null);
    if (verdict === null) reviewFailed = true;
    else keep = verdict;
  }

  const removed: SweepReport["removed"] = [];
  const vetoed: SweepReport["vetoed"] = [];
  // A clone created during the review may borrow a candidate's objects, and
  // creating it does not touch the candidate, so the quiet-days rule misses it.
  const removal = {
    ...options,
    borrowed: reviewFailed || candidates.length === 0 ? null : await walk(),
  };
  for (const candidate of reviewFailed ? [] : candidates) {
    const reason = keep.get(candidate.path);
    if (reason !== undefined) {
      vetoed.push({ path: candidate.path, reason });
      continue;
    }
    const result = await removeCheckout(candidate.path, removal, repos).catch(() => null);
    if (result?.removed) removed.push({ path: candidate.path, freedBytes: result.freedBytes });
  }
  let disk = await readDisk(options.root);
  let cachesPruned: string[] = [];
  if (disk && disk.freeBytes / disk.totalBytes < LOW_DISK_FRACTION) {
    cachesPruned = await prune();
    disk = await readDisk(options.root);
  }
  return {
    removed,
    freedBytes: removed.reduce((sum, entry) => sum + (entry.freedBytes ?? 0), 0),
    kept: checkouts.length - removed.length,
    vetoed,
    reviewFailed,
    cachesPruned,
    disk,
  };
}

const GB = 1024 ** 3;
const gb = (bytes: number) => `${(bytes / GB).toFixed(1)} GB`;

/** One plain sentence on what a sweep did, or null when it did nothing worth a line. */
export function describeSweep(report: SweepReport): string | null {
  const low =
    report.disk !== null && report.disk.freeBytes / report.disk.totalBytes < LOW_DISK_FRACTION;
  if (
    report.removed.length === 0 &&
    report.vetoed.length === 0 &&
    !report.reviewFailed &&
    report.cachesPruned.length === 0 &&
    !low
  )
    return null;
  const parts: string[] = [];
  if (report.reviewFailed) {
    parts.push("Removed no git checkout because the review of the spare ones did not finish.");
  } else if (report.removed.length > 0) {
    const n = report.removed.length;
    parts.push(
      `Removed ${n} spare git checkout${n === 1 ? "" : "s"}, freeing ${gb(report.freedBytes)}.`,
    );
  } else if (report.vetoed.length === 0) {
    parts.push("No git checkout could be removed without losing work.");
  }
  if (report.vetoed.length > 0) {
    // Paths only: this line reaches the practice agent's later prompts, and
    // the reviewer's reasons come from text other people may have written.
    parts.push(`Kept on review: ${report.vetoed.map(({ path }) => path).join(", ")}.`);
  }
  if (report.cachesPruned.length > 0) {
    parts.push(`Pruned the ${report.cachesPruned.join(", ")} caches because the disk was low.`);
  }
  if (report.disk)
    parts.push(`${gb(report.disk.freeBytes)} of ${gb(report.disk.totalBytes)} is free.`);
  return parts.join(" ");
}

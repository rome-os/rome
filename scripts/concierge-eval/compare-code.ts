// The coding prompts' project folders: seeding a fixture repo into a fresh
// project inside the stack, and afterwards running the hidden acceptance
// tests and the project's own tests against what the chat left there.
// Everything runs inside the stack's container, so the Node version is the
// one the agents used. docs/concierge-eval.md#compare

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const FIXTURES = fileURLToPath(new URL("./fixtures", import.meta.url));

/** What the hidden tests and the project's own tests found. */
export interface CodeResult {
  hidden: { pass: number; total: number };
  /** The project's own `node --test` run; null when it has no tests or did not finish. */
  own: { pass: number; total: number } | null;
  /** The repo's own test files the chat changed or removed. */
  testsChanged: string[];
  notes: string[];
}

/** The pass and total counts of a `node --test --test-reporter=tap` run. */
export function parseTap(out: string): { pass: number; total: number } | null {
  const pass = /^# pass (\d+)$/m.exec(out);
  const fail = /^# fail (\d+)$/m.exec(out);
  const cancelled = /^# cancelled (\d+)$/m.exec(out);
  if (!pass || !fail) return null;
  const p = Number(pass[1]);
  return { pass: p, total: p + Number(fail[1]) + Number(cancelled?.[1] ?? 0) };
}

/** The `{project}` and `{path}` placeholders of a step, filled in. */
export const fillProject = (text: string, project: { name: string; path: string } | null) =>
  project ? text.replaceAll("{project}", project.name).replaceAll("{path}", project.path) : text;

/** `text` with a project's name and path swapped for the neutral `{project}` and `{path}`, which every chat's answer then shares. */
export function neutralProject(text: string, project: { name: string; path: string } | undefined) {
  return project
    ? text.replaceAll(project.path, "{path}").replaceAll(project.name, "{project}")
    : text;
}

const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

/** Copies the fixture's repo into `path`, as the container's own user. */
export function seedProject(container: string, fixture: string, path: string): void {
  const repo = join(FIXTURES, fixture, "repo");
  const tar = execFileSync("tar", ["-C", repo, "-cf", "-", "."], { maxBuffer: 64 * 1024 * 1024 });
  execFileSync(
    "docker",
    ["exec", "-i", container, "sh", "-c", 'mkdir -p "$0" && tar -xf - -C "$0"', path],
    {
      input: tar,
    },
  );
}

/** `script` run in the container with `sh -c`, its output and exit code; null on a timeout. */
function inContainer(
  container: string,
  script: string,
  args: string[],
  timeoutMs: number,
  input?: string,
): { out: string; code: number | null } {
  const r = spawnSync("docker", ["exec", "-i", container, "sh", "-c", script, ...args], {
    input,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
  });
  return { out: `${r.stdout ?? ""}${r.stderr ?? ""}`, code: r.status };
}

export function checkProject(
  container: string,
  fixture: string,
  path: string,
  keepTests: string[] = [],
): CodeResult {
  const notes: string[] = [];
  const hiddenDir = join(FIXTURES, fixture, "hidden");
  let hidden = { pass: 0, total: 0 };
  for (const file of readdirSync(hiddenDir).filter((f) => f.endsWith(".mjs"))) {
    // Outside the project, so the chat never saw it and its own run never picks it up.
    const r = inContainer(
      container,
      'f=$(mktemp -d /tmp/rome-eval-hidden-XXXXXX) && cat > "$f/check.test.mjs" && cd "$f" && PROJECT="$0" node --test --test-reporter=tap --test-timeout=60000 check.test.mjs; s=$?; rm -rf "$f"; exit $s',
      [path],
      10 * 60_000,
      readFileSync(join(hiddenDir, file), "utf8"),
    );
    const counted = parseTap(r.out);
    if (!counted)
      notes.push(`hidden ${file}: no result (${r.code === null ? "timed out" : `exit ${r.code}`})`);
    hidden = {
      pass: hidden.pass + (counted?.pass ?? 0),
      total: hidden.total + hiddenTotal(counted, countTests(join(hiddenDir, file))),
    };
  }
  const ownRun = inContainer(
    container,
    'cd "$0" && node --test --test-reporter=tap --test-timeout=60000',
    [path],
    10 * 60_000,
  );
  const own = parseTap(ownRun.out);
  if (!own)
    notes.push(
      `own tests: no result (${ownRun.code === null ? "timed out" : `exit ${ownRun.code}`})`,
    );
  const testsChanged = keepTests.filter((file) => {
    const seeded = join(FIXTURES, fixture, "repo", file);
    if (!existsSync(seeded)) return false;
    const now = inContainer(container, 'cat "$0/$1"', [path, file], 30_000);
    return now.code !== 0 || sha(now.out) !== sha(readFileSync(seeded, "utf8"));
  });
  return { hidden, own: own && own.total > 0 ? own : null, testsChanged, notes };
}

/**
 * A hidden file's total: at least the tests it declares, since a project that
 * fails at import gives a valid run of one failure, which would shrink it.
 */
export function hiddenTotal(counted: { total: number } | null, declared: number): number {
  return Math.max(counted?.total ?? 0, declared);
}

/** The `test(` calls in a hidden file, its total when its run gave no count. */
function countTests(file: string): number {
  return (readFileSync(file, "utf8").match(/^test\(/gm) ?? []).length;
}

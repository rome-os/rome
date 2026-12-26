import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "rome-opencode-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ["config", "work", "idle"]) mkdirSync(join(root, name));

  function worker(mode) {
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./worker.mjs", import.meta.url)), mode],
      {
        cwd: root,
        env: { HOME: root, PATH: process.env.PATH },
        encoding: "utf8",
        timeout: 60000,
        killSignal: "SIGKILL",
      },
    );
    if (result.error) throw result.error;
    assert.equal(result.signal, null, result.stderr);
    if (result.status === 0) assert.equal(result.stdout.trim(), "closed", result.stderr);
    else assert.equal(result.status, 77, result.stderr + result.stdout);
    return result.status;
  }

  function run(mode) {
    // OpenCode can start work inside create(). A parent consumes permission to open
    // this database before starting the child, not after the SDK reports ready.
    rmdirSync(join(root, "idle"));
    const status = worker(mode);
    if (status === 0) mkdirSync(join(root, "idle"));
    return status;
  }

  return { run, worker, trace: () => readFileSync(join(root, "trace"), "utf8").trim().split("\n") };
}

test("an unclean exit blocks a second worker before the SDK can resume", (t) => {
  const { run, worker, trace } = fixture(t);
  assert.equal(run("crash"), 77);
  assert.deepEqual(trace(), ["open", "request"]);
  assert.throws(() => run("resume"), { code: "ENOENT" });
  assert.deepEqual(trace(), ["open", "request"]);

  // Positive control: open the same database without the parent guard or a new prompt.
  assert.equal(worker("control"), 0);
  assert.deepEqual(trace(), ["open", "request", "open", "request"]);
});

test("a clean exit allows the next worker to continue the same conversation", (t) => {
  const { run, trace } = fixture(t);
  assert.equal(run("first"), 0);
  assert.equal(run("resume"), 0);
  assert.deepEqual(trace(), ["open", "request", "open", "request"]);
});

for (const mode of ["deny", "allow", "revoke"]) {
  test(`tool permission: ${mode}`, (t) => {
    const { run, trace } = fixture(t);
    assert.equal(run(mode), 0);
    const calls = mode === "allow" ? ["effect"] : mode === "revoke" ? ["refused"] : [];
    assert.deepEqual(trace(), ["open", "request", ...calls, "request"]);
  });
}

/**
 * Builds the Computer Use test program and runs its native tests, then checks
 * that a Node parent reaches it over descriptor 3, the way the app starts it.
 * Runs on an Apple silicon Mac: `node scripts/test-computer-use.mjs`.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildComputerUse } from "./build-computer-use.mjs";

const directory = mkdtempSync(join(tmpdir(), "rome-computer-use-test-"));
const binary = join(directory, "rome-computer-use-test");
try {
  assert.ok(
    buildComputerUse({ output: binary, selfTest: true }),
    "Run this on an Apple silicon Mac.",
  );
  const native = spawnSync(binary, ["--self-test"], { stdio: "inherit" });
  assert.equal(native.status, 0, "The native self-test failed.");
  await nodeHandshake(binary);
} finally {
  rmSync(directory, { recursive: true, force: true });
}

/** The app's side of the link: one hello on descriptor 3, then closing it ends the helper. */
async function nodeHandshake(executable) {
  const helper = spawn(executable, ["--self-test-serve"], {
    stdio: ["ignore", "inherit", "inherit", "pipe"],
  });
  const exited = once(helper, "exit");
  const socket = helper.stdio[3];
  const timeout = setTimeout(() => helper.kill("SIGKILL"), 8_000);
  try {
    const body = Buffer.from(
      JSON.stringify({ v: 1, id: "node-host", method: "hello", params: { sessionApi: 5 } }),
    );
    const header = Buffer.alloc(8);
    header.writeUInt32BE(body.length);
    socket.write(Buffer.concat([header, body]));
    let frame = Buffer.alloc(0);
    while (frame.length < 8 || frame.length < 8 + frame.readUInt32BE(0)) {
      const [chunk] = await once(socket, "data");
      frame = Buffer.concat([frame, chunk]);
    }
    assert.equal(frame.readUInt32BE(0), frame.length - 8);
    assert.equal(frame.readUInt32BE(4), 0);
    const reply = JSON.parse(frame.subarray(8));
    assert.equal(reply.id, "node-host");
    assert.equal(reply.ok, true);
    assert.equal(reply.result.sessionApi, 5);
    assert.equal(reply.result.helperPid, helper.pid);
    socket.end();
    assert.deepEqual(await exited, [0, null]);
    console.log(
      `Node ${process.versions.node} reached the helper on descriptor 3, which exited when the link closed.`,
    );
  } finally {
    clearTimeout(timeout);
    if (helper.exitCode === null && helper.signalCode === null) helper.kill("SIGKILL");
  }
}

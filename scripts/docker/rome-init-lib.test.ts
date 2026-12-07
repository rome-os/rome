import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";

const execFileAsync = promisify(execFile);
const lib = fileURLToPath(new URL("./rome-init-lib.sh", import.meta.url));

// Outside a container gosu is missing, so the lib runs in single-UID mode and
// run_as_rome runs the command as the test's own user.
describe("provision_login_secret", () => {
  let workDir: string;
  let secretFile: string;
  let envDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "rome-init-lib-test-"));
    secretFile = join(workDir, "jwt-secret");
    envDir = join(workDir, "env");
    await mkdir(envDir);
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  function provision() {
    return execFileAsync("bash", [
      "-c",
      'source "$0"; provision_login_secret "$1" "$2"',
      lib,
      secretFile,
      envDir,
    ]);
  }

  const envEntry = () => join(envDir, "ROME_JWT_SECRET");
  const modeOf = async (path: string) => (await stat(path)).mode & 0o777;

  it("creates a private secret once and hands the same one to the services each boot", async () => {
    await provision();
    const first = await readFile(envEntry(), "utf8");
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await readFile(secretFile, "utf8")).toBe(first);
    expect(await modeOf(secretFile)).toBe(0o600);

    await provision();
    expect(await readFile(envEntry(), "utf8")).toBe(first);
  });

  it("makes an existing world-readable environment entry private", async () => {
    await writeFile(envEntry(), "");
    await chmod(envEntry(), 0o644);
    await provision();
    expect(await modeOf(envEntry())).toBe(0o600);
  });

  it("refuses a secret file that holds anything but a 64-character hex secret", async () => {
    await writeFile(secretFile, "root:x:0:0:root:/root:/bin/bash\n");
    await expect(provision()).rejects.toThrow("is not a 64-character hex secret");
  });
});

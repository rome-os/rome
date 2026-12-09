import { afterEach, describe, expect, it } from "@rstest/core";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as storage from "./storage.js";
import { readPrivateJson, writePrivateJson } from "./storage.js";

const directories: string[] = [];
afterEach(async () => {
  for (const dir of directories.splice(0)) await rm(dir, { force: true, recursive: true });
});

describe("private credential storage", () => {
  it("distinguishes a missing file, a JSON null, malformed JSON and a read error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rome-private-json-"));
    directories.push(dir);
    const path = join(dir, "test.json");
    expect(storage.readPrivateJsonResult(path)).toEqual({ state: "missing" });
    await writeFile(path, "null");
    expect(storage.readPrivateJsonResult(path)).toEqual({ state: "ok", value: null });
    await writeFile(path, "{");
    expect(storage.readPrivateJsonResult(path)).toMatchObject({ state: "unreadable" });
    expect(storage.readPrivateJsonResult(dir)).toMatchObject({ state: "unreadable" });
  });

  it("reports a dangling config symlink as unreadable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rome-private-symlink-"));
    directories.push(dir);
    const path = join(dir, "config.json");
    await symlink(join(dir, "missing.json"), path, "file");
    expect(storage.readPrivateJsonResult(path)).toEqual({
      state: "unreadable",
      reason: "dangling symlink",
    });
  });

  it.skipIf(process.platform === "win32")(
    "rejects a config FIFO without waiting for its contents",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "rome-private-fifo-"));
      directories.push(dir);
      const path = join(dir, "config.json");
      execFileSync("mkfifo", [path]);
      // A blocked FIFO read cannot time out on the same event loop.
      const result = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          "const { readPrivateJsonResult } = await import(process.argv[1]); console.log(JSON.stringify(readPrivateJsonResult(process.argv[2])));",
          new URL("../dist/storage.js", import.meta.url).href,
          path,
        ],
        { encoding: "utf8", timeout: 2000 },
      );
      expect(JSON.parse(result)).toEqual({ state: "unreadable", reason: "not a regular file" });
    },
  );

  it("restricts access and atomically replaces persisted credentials", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rome-node-credentials-"));
    directories.push(dir);
    const path = join(dir, "private", "credential.json");
    expect(await readPrivateJson(path)).toBeNull();
    await writePrivateJson(path, { token: "first" });
    await writePrivateJson(path, { token: "replacement" });
    expect(await readPrivateJson(path)).toEqual({ token: "replacement" });
    if (process.platform !== "win32") {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect((await stat(join(dir, "private"))).mode & 0o777).toBe(0o700);
    }
    await writeFile(path, "malformed json");
    expect(await readPrivateJson(path)).toBeNull();
  });
});

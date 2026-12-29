import { link, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { withOpenCodeThread } from "./thread-store.js";

const clean = { exitCode: 0, closed: true, settled: true };
let root: string;
const request = () => ({
  root,
  workingDir: root,
  billingScope: "account-a:1",
  model: "google-ai-plan/gemini-4-neon",
});
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rome-oc-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function seed() {
  let resume = "";
  let path = "";
  await withOpenCodeThread(request(), async (thread) => {
    expect(thread.resume).toBe(false);
    resume = thread.sessionID;
    path = thread.database;
    await writeFile(path, "history");
    return clean;
  });
  return { resume, path };
}

describe("OpenCode thread ownership", () => {
  it("rejects both owners when their databases share an inode", async () => {
    const a = await seed(),
      b = await seed();
    await rm(b.path);
    await link(a.path, b.path);
    const run = rs.fn(async () => clean);
    for (const { resume } of [a, b])
      await expect(withOpenCodeThread({ ...request(), resume }, run)).rejects.toThrow("database");
    expect(run).not.toHaveBeenCalled();
  });

  it("allows one live owner and returns ownership only after a clean exit", async () => {
    const { resume } = await seed();
    const input = { ...request(), resume };
    const second = rs.fn(async () => clean);
    await withOpenCodeThread(input, async () => {
      await expect(withOpenCodeThread(input, second)).rejects.toThrow("active");
      expect(second).not.toHaveBeenCalled();
      return clean;
    });
    await withOpenCodeThread(input, async (thread) => {
      expect(thread.sessionID).toBe(resume);
      expect(thread.resume).toBe(true);
      expect(await readFile(thread.database, "utf8")).toBe("history");
      return clean;
    });
  });

  it.each([
    { ...clean, exitCode: null },
    { ...clean, exitCode: 77 },
    { ...clean, closed: false },
    { ...clean, settled: false },
  ])("quarantines an uncertain exit %j", async (exit) => {
    const { resume } = await seed();
    const input = { ...request(), resume };
    await expect(withOpenCodeThread(input, async () => exit)).rejects.toThrow("cleanly");
    const run = rs.fn(async () => clean);
    await expect(withOpenCodeThread(input, run)).rejects.toThrow("cleanly");
    expect(run).not.toHaveBeenCalled();
  });

  it("never reopens a database after a failed first run", async () => {
    let resume = "";
    await expect(
      withOpenCodeThread(request(), async (thread) => {
        resume = thread.sessionID;
        await writeFile(thread.database, "pending");
        throw new Error("worker lost");
      }),
    ).rejects.toThrow("worker lost");
    const run = rs.fn(async () => clean);
    await expect(withOpenCodeThread({ ...request(), resume }, run)).rejects.toThrow("cleanly");
    expect(run).not.toHaveBeenCalled();
  });

  it("rejects a different binding without consuming the original owner's next start", async () => {
    const { resume } = await seed();
    const input = { ...request(), resume };
    const run = rs.fn(async () => clean);
    for (const mismatch of [
      { billingScope: "account-a:2" },
      { model: "another-model" },
      { workingDir: tmpdir() },
    ]) {
      await expect(withOpenCodeThread({ ...input, ...mismatch }, run)).rejects.toThrow("binding");
    }
    expect(run).not.toHaveBeenCalled();
    await withOpenCodeThread(input, run);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("does not create a missing database or follow a replacement link", async () => {
    const { resume, path } = await seed();
    const input = { ...request(), resume };
    const run = rs.fn(async () => clean);
    await rm(path);
    await expect(withOpenCodeThread(input, run)).rejects.toThrow();
    await symlink(join(root, resume, "binding.json"), path);
    await expect(withOpenCodeThread(input, run)).rejects.toThrow("database");
    await expect(withOpenCodeThread({ ...input, resume: "../other" }, run)).rejects.toThrow("ID");
    expect(run).not.toHaveBeenCalled();
  });
});

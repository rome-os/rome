import { execFileSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "@rstest/core";
import {
  isComputerUseOptedIn,
  migrateComputerUseOptIn,
  optInStatePath,
  readComputerUseOptIn,
  setComputerUseOptIn,
} from "../host.js";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "rome-cu-opt-in-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

it("rejects symlinks at the opt-in file and default preferences directory", () => {
  const path = optInStatePath(home);
  setComputerUseOptIn(true, { home });
  const target = join(home, "target.json");
  renameSync(path, target);
  symlinkSync(target, path);
  expect(readComputerUseOptIn({ path })).toEqual({ optedIn: false });

  setComputerUseOptIn(true, { home });
  const directory = dirname(path);
  const moved = join(home, "moved");
  renameSync(directory, moved);
  symlinkSync(moved, directory, "dir");
  expect(readComputerUseOptIn({ home })).toEqual({ optedIn: false });
});

it.skipIf(process.platform === "win32")("rejects a FIFO with no writer", () => {
  const path = join(home, "opt-in.fifo");
  execFileSync("mkfifo", [path]);
  expect(readComputerUseOptIn({ path })).toEqual({ optedIn: false });
});

it("rejects permissive default records and oversized files", () => {
  const path = optInStatePath(home);
  setComputerUseOptIn(true, { home });
  chmodSync(path, 0o644);
  expect(readComputerUseOptIn({ home })).toEqual({ optedIn: false });
  expect(readComputerUseOptIn({ path }).optedIn).toBe(true);
  writeFileSync(path, JSON.stringify({ version: 1, optedIn: true, padding: " ".repeat(4096) }));
  expect(readComputerUseOptIn({ path })).toEqual({ optedIn: false });
});

it.each([
  0o775, 0o757,
])("rejects writable preferences directories and repairs them on write (%i)", (mode) => {
  const path = optInStatePath(home);
  const directory = dirname(path);
  setComputerUseOptIn(true, { home });
  chmodSync(directory, mode);
  expect(readComputerUseOptIn({ home })).toEqual({ optedIn: false });
  const state = setComputerUseOptIn(true, { home });
  expect(readComputerUseOptIn({ home })).toEqual(state);
  expect(lstatSync(directory).mode & 0o777).toBe(0o755);
  expect(lstatSync(path).mode & 0o777).toBe(0o600);
});

it("restores 0o755 on an existing 0o700 preferences directory or under umask 077", () => {
  const path = optInStatePath(home);
  const directory = dirname(path);
  const previous = process.umask(0o077);
  try {
    setComputerUseOptIn(true, { home });
    expect(lstatSync(directory).mode & 0o777).toBe(0o755);
    chmodSync(directory, 0o700);
    setComputerUseOptIn(false, { home });
    expect(lstatSync(directory).mode & 0o777).toBe(0o755);
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
  } finally {
    process.umask(previous);
  }
});

it("preserves opt-out if it is written while startup checks the audit record", () => {
  migrateComputerUseOptIn(
    () => {
      setComputerUseOptIn(false, { home, source: "manual" });
      return true;
    },
    { home },
  );
  expect(readComputerUseOptIn({ home })).toEqual({
    version: 1,
    optedIn: false,
    source: "manual",
  });
});
it("defaults to false and stores opt-in and opt-out as complete private records", () => {
  const path = optInStatePath(home);
  expect(path).toBe(join(home, ".rome-computer-use", "opt-in.json"));
  expect(readComputerUseOptIn({ home })).toEqual({ optedIn: false });
  const state = setComputerUseOptIn(true, { home, source: "setup", now: () => 0 });
  expect(state).toEqual({
    version: 1,
    optedIn: true,
    source: "setup",
    optedInAt: "1970-01-01T00:00:00.000Z",
  });
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(state);
  expect(lstatSync(dirname(path)).mode & 0o777).toBe(0o755);
  const before = lstatSync(path);
  expect(before.mode & 0o777).toBe(0o600);
  expect(isComputerUseOptedIn({ path })).toBe(true);

  setComputerUseOptIn(false, { path, source: "manual" });
  expect(lstatSync(path).ino).not.toBe(before.ino);
  expect(readComputerUseOptIn({ path })).toEqual({ version: 1, optedIn: false, source: "manual" });
  expect(lstatSync(path).mode & 0o777).toBe(0o600);
  expect(readdirSync(dirname(path))).toEqual(["opt-in.json"]);
});

it("fails closed for unreadable records and migrates grants only when the file is absent", () => {
  const path = optInStatePath(home);
  expect(setComputerUseOptIn(true, { home, source: "existing_grant" })).toMatchObject({
    optedIn: true,
    source: "existing_grant",
  });
  const disabled = setComputerUseOptIn(false, { home, source: "manual" });
  expect(setComputerUseOptIn(true, { home, source: "existing_grant" })).toEqual(disabled);
  expect(readComputerUseOptIn({ home })).toEqual(disabled);

  for (const invalid of ["{", '{"version":2,"optedIn":true}', '{"version":1,"optedIn":"true"}']) {
    writeFileSync(path, invalid);
    expect(readComputerUseOptIn({ home })).toEqual({ optedIn: false });
    expect(setComputerUseOptIn(true, { home, source: "existing_grant" })).toEqual({
      optedIn: false,
    });
    expect(readFileSync(path, "utf8")).toBe(invalid);
  }
});

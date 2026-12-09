import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

type PrivateJsonResult =
  | { state: "missing" }
  | { state: "ok"; value: unknown }
  | { state: "unreadable"; reason: string };

/** Reads small local settings synchronously so admission can check them immediately before dispatch. */
export function readPrivateJsonResult(path: string): PrivateJsonResult {
  try {
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return lstatSync(path, { throwIfNoEntry: false })
        ? { state: "unreadable", reason: "dangling symlink" }
        : { state: "missing" };
    }
    try {
      if (!fstatSync(fd).isFile()) return { state: "unreadable", reason: "not a regular file" };
      return { state: "ok", value: JSON.parse(readFileSync(fd, "utf8")) };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      state: "unreadable",
      reason: error instanceof SyntaxError ? "invalid JSON" : (code ?? "read error"),
    };
  }
}

export async function readPrivateJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT")
      return null;
    throw new Error("Could not read the local credential file.");
  }
}

/** Creates `dir` readable only by this OS user: mode 0700, or an owner-only ACL on Windows. */
export async function ensurePrivateDirectory(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    const run = promisify(execFile);
    // Git Bash can put its incompatible whoami.exe ahead of Windows system tools on PATH.
    const systemDirectory = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
    const { stdout } = await run(join(systemDirectory, "whoami.exe"), [
      "/user",
      "/fo",
      "csv",
      "/nh",
    ]);
    const sid = stdout.match(/S-1-\d+(?:-\d+)+/)?.[0];
    if (!sid) throw new Error("Could not determine the Windows account identity.");
    await run(join(systemDirectory, "icacls.exe"), [
      dir,
      "/inheritance:r",
      "/grant:r",
      `*${sid}:(OI)(CI)F`,
    ]);
  } else await chmod(dir, 0o700);
}

/** Runs the update after directory setup and returns its value once the rename succeeds. */
export function writePrivateJson<T>(path: string, update: () => T): Promise<T>;
export function writePrivateJson(path: string, value: unknown): Promise<void>;
export async function writePrivateJson(path: string, value: unknown): Promise<unknown> {
  await ensurePrivateDirectory(dirname(path));
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const options = { mode: 0o600, flag: "wx" };
    if (typeof value === "function") {
      // Read and rename in the same turn so directory setup cannot leave the update holding a stale value.
      const next = value();
      writeFileSync(temporary, JSON.stringify(next), options);
      renameSync(temporary, path);
      return next;
    } else {
      await writeFile(temporary, JSON.stringify(value), options);
      await rename(temporary, path);
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

export interface CredentialStore<T> {
  load(): Promise<unknown>;
  save(value: T): Promise<void>;
  clear(): Promise<void>;
}

export function createFileCredentialStore<T>(path: string): CredentialStore<T> {
  return {
    load: () => readPrivateJson(path),
    save: (value) => writePrivateJson(path, value),
    clear: () => rm(path, { force: true }),
  };
}

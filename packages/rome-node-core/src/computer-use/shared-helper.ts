import { constants, realpathSync } from "node:fs";
import * as files from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const APP_NAME = "Rome Computer Use.app";
const DARWIN_O_EXLOCK = 0x20;

/** The account home that getpwuid returns to the native helper. */
export function userHome(): string {
  if (process.env.NODE_ENV === "test")
    throw new Error("Tests must supply a temporary helper home or socket path");
  return realpathSync(userInfo().homedir);
}

export function stagedHelperPath(home = userHome()): string {
  return join(home, ".rome-computer-use", APP_NAME);
}

/** Bundle publication, service registration and every kickstart share this cross-process lock. */
export async function withHelperLock<T>(
  parent: string,
  operation: (fd: number) => Promise<T>,
): Promise<T> {
  const uid = process.getuid!();
  const directory = await files.lstat(parent);
  if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o022) !== 0) {
    throw new Error("Unsafe helper directory");
  }
  const lockPath = join(parent, ".staging.lock");
  const deadline = Date.now() + 120_000;
  // Darwin's O_EXLOCK attaches the flock to the open file description, shared across spawn.
  const darwin = process.platform === "darwin";
  const flags = constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW;
  async function acquire() {
    for (;;) {
      try {
        return await files.open(
          lockPath,
          flags | (darwin ? DARWIN_O_EXLOCK | constants.O_NONBLOCK : 0),
          0o600,
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EAGAIN" || Date.now() >= deadline)
          throw error;
        await delay(50);
      }
    }
  }
  const handle = await acquire();
  let lock: import("node:sqlite").DatabaseSync | undefined;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) {
      throw new Error("Unsafe staging lock");
    }
    if (!darwin) {
      const { DatabaseSync } = await import("node:sqlite");
      lock = new DatabaseSync(lockPath);
      for (;;) {
        try {
          lock.exec("BEGIN IMMEDIATE");
          break;
        } catch (error) {
          if ((error as { errcode?: number }).errcode !== 5 || Date.now() >= deadline) throw error;
          await delay(50);
        }
      }
    }
    return await operation(handle.fd);
  } finally {
    lock?.close();
    await handle.close();
  }
}

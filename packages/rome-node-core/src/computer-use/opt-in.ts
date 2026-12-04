import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isRecord } from "../actions.js";

const sources = [
  "setup",
  "tray",
  "request_access",
  "onboarding",
  "existing_grant",
  "manual",
] as const;
export type ComputerUseOptInSource = (typeof sources)[number];

export type ComputerUseOptInState =
  | { optedIn: false; version?: undefined; source?: undefined; optedInAt?: undefined }
  | { version: 1; optedIn: boolean; source?: ComputerUseOptInSource; optedInAt?: string };

interface OptInLocation {
  path?: string;
  home?: string;
}

export function optInStatePath(home = homedir()): string {
  return join(home, ".rome-computer-use", "opt-in.json");
}

export function readComputerUseOptIn(options: OptInLocation = {}): ComputerUseOptInState {
  try {
    const filePath = options.path ?? optInStatePath(options.home);
    const uid = process.getuid?.();
    if (options.path === undefined) {
      const directory = lstatSync(dirname(filePath));
      if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o022) !== 0)
        return { optedIn: false };
    }
    const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let state: unknown;
    try {
      const info = fstatSync(fd);
      if (
        !info.isFile() ||
        info.size > 4096 ||
        (options.path === undefined && (info.uid !== uid || (info.mode & 0o077) !== 0))
      ) {
        return { optedIn: false };
      }
      state = JSON.parse(readFileSync(fd, "utf8"));
    } finally {
      closeSync(fd);
    }
    if (!isRecord(state) || state.version !== 1 || typeof state.optedIn !== "boolean")
      return { optedIn: false };
    const source = sources.find((source) => source === state.source);
    return {
      version: 1,
      optedIn: state.optedIn,
      ...(source && { source }),
      ...(typeof state.optedInAt === "string" && { optedInAt: state.optedInAt }),
    };
  } catch {
    return { optedIn: false };
  }
}

export function isComputerUseOptedIn(options?: OptInLocation): boolean {
  return readComputerUseOptIn(options).optedIn;
}

export function migrateComputerUseOptIn(
  hasExistingGrant: () => boolean,
  options: OptInLocation = {},
) {
  if (!existsSync(options.path ?? optInStatePath(options.home)) && hasExistingGrant())
    setComputerUseOptIn(true, { ...options, source: "existing_grant" });
}

export function setComputerUseOptIn(
  optedIn: boolean,
  {
    source,
    path,
    home,
    now = Date.now,
  }: OptInLocation & {
    source?: ComputerUseOptInSource;
    now?: () => number;
  } = {},
): ComputerUseOptInState {
  const destination = path ?? optInStatePath(home);
  if (source === "existing_grant" && lstatSync(destination, { throwIfNoEntry: false }))
    return readComputerUseOptIn({ path, home });
  const state = {
    version: 1 as const,
    optedIn,
    ...(source && { source }),
    ...(optedIn && { optedInAt: new Date(now()).toISOString() }),
  };
  const directory = dirname(destination);
  mkdirSync(directory, { recursive: true, mode: 0o755 });
  if (path === undefined) {
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.uid !== process.getuid?.())
      throw new Error("Unsafe Computer Use preferences directory");
    if ((info.mode & 0o7777) !== 0o755) chmodSync(directory, 0o755);
  }
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, `${JSON.stringify(state)}\n`);
    } finally {
      closeSync(fd);
    }
    if (source === "existing_grant") {
      // Publish only if absent so migration cannot race with an explicit choice.
      linkSync(temporary, destination);
    } else {
      renameSync(temporary, destination);
    }
    return state;
  } catch (error) {
    if (source === "existing_grant" && (error as NodeJS.ErrnoException).code === "EEXIST")
      return readComputerUseOptIn({ path, home });
    throw error;
  } finally {
    try {
      unlinkSync(temporary);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

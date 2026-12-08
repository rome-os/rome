import { execFile as nodeExecFile, spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:fs";
import * as files from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { APP_NAME, RELEASE_SIGNING_REQUIREMENT, stagedHelperPath } from "./launch.js";

const lsregister =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const stagingPrefix = ".Rome Computer Use.staging-";
const backupPrefix = ".Rome Computer Use.old-";
const executable = "Contents/MacOS/RomeComputerUse";
const DARWIN_O_EXLOCK = 0x20;
const defaultStaleCleanupMs = 5 * 60_000;

const execFileAsync = promisify(nodeExecFile);

export type PublishBundle = (
  source: string,
  destination: string,
  replace: boolean,
) => void | Promise<void>;

export interface StagingOptions {
  templatePath: string;
  stagedPath?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  fs?: Pick<typeof files, "access" | "chmod" | "lstat" | "mkdir" | "mkdtemp" | "readdir" | "rm">;
  execFile?: (
    tool: string,
    args: string[],
    options: { timeout: number; killSignal: "SIGKILL"; encoding: "utf8" },
  ) => Promise<{ stdout: string; stderr: string }>;
  publish?: PublishBundle;
  commandTimeoutMs?: number;
  staleCleanupMs?: number;
  log: { warn(message: string): void; error(message: string): void };
}

// Queue by lock path. Consecutive requests for the same template share a result.
const staging = new Map<string, { path: string; template: string; result: Promise<boolean> }>();

export function stageComputerUseHelper(options: StagingOptions): Promise<boolean> {
  if ((options.platform ?? process.platform) !== "darwin") return Promise.resolve(false);
  const path = options.stagedPath ?? stagedHelperPath(options.homeDir);
  const key = resolve(dirname(path), ".staging.lock");
  const active = staging.get(key);
  if (active?.path === path && active.template === options.templatePath) return active.result;
  const result = (active?.result ?? Promise.resolve())
    .then(() => syncHelper(options, path))
    .catch((error) => {
      options.log.error(`Computer Use helper unavailable at ${path}: ${error}`);
      return false;
    })
    .finally(() => {
      if (staging.get(key)?.result === result) staging.delete(key);
    });
  staging.set(key, { path, template: options.templatePath, result });
  return result;
}

async function syncHelper(options: StagingOptions, stagedPath: string): Promise<boolean> {
  const { templatePath, log, fs = files, publish } = options;
  const parent = dirname(stagedPath);
  const uid = process.getuid!();
  const staleCleanupMs = options.staleCleanupMs ?? defaultStaleCleanupMs;

  function execFile(tool: string, args: string[]) {
    return (options.execFile ?? execFileAsync)(tool, args, {
      timeout: options.commandTimeoutMs ?? (tool === "/usr/bin/ditto" ? 30_000 : 15_000),
      killSignal: "SIGKILL",
      encoding: "utf8",
    });
  }

  async function ownedDirectory(path: string) {
    const info = await fs.lstat(path);
    if (!info.isDirectory() || info.uid !== uid) {
      throw new Error(`Unsafe helper directory: ${path}`);
    }
    return info;
  }

  async function setMode(path: string, directory: boolean) {
    const info = await fs.lstat(path);
    if (info.uid !== uid || (directory ? !info.isDirectory() : !info.isFile())) {
      throw new Error(`Unsafe helper bundle entry: ${path}`);
    }
    const mode = directory ? 0o755 : 0o644;
    if ((info.mode & 0o7777) !== mode) await fs.chmod(path, mode);
  }

  // iconservicesagent runs as a separate user and needs traversal + read access for the app icon.
  async function makeReadable(app: string) {
    for (const directory of ["", "Contents", "Contents/MacOS", "Contents/Resources"]) {
      await setMode(join(app, directory), true);
    }
    await setMode(join(app, "Contents/Info.plist"), false);
    const resources = join(app, "Contents/Resources");
    for (const name of await fs.readdir(resources)) {
      if (name.endsWith(".icns") || name === "Assets.car") {
        await setMode(join(resources, name), false);
      }
    }
  }

  async function verify(app: string) {
    for (const directory of [app, join(app, "Contents"), join(app, "Contents/MacOS")]) {
      if (!(await fs.lstat(directory)).isDirectory()) {
        throw new Error(`Invalid helper: ${directory}`);
      }
    }
    const binary = join(app, executable);
    if (!(await fs.lstat(binary)).isFile()) {
      throw new Error(`Invalid helper executable: ${binary}`);
    }
    await fs.access(binary, constants.X_OK);
    await execFile("/usr/bin/codesign", [
      "--verify",
      "--deep",
      "--strict",
      `-R=${RELEASE_SIGNING_REQUIREMENT}`,
      app,
    ]);
  }

  async function codeHash(app: string) {
    const { stdout, stderr } = await execFile("/usr/bin/codesign", [
      "--display",
      "--verbose=3",
      app,
    ]);
    const cdhash = /^CDHash=([0-9a-f]{40})$/m.exec(`${stderr}\n${stdout}`)?.[1];
    if (!cdhash) throw new Error(`Invalid helper identity: ${app}`);
    return cdhash;
  }

  async function bundleVersion(app: string) {
    const plist = await execFile("/usr/bin/plutil", [
      "-convert",
      "json",
      "-o",
      "-",
      join(app, "Contents/Info.plist"),
    ]);
    const { CFBundleVersion: build, CFBundleShortVersionString: version } = JSON.parse(
      plist.stdout,
    );
    if (
      typeof build !== "string" ||
      !/^\d{1,15}$/.test(build) ||
      typeof version !== "string" ||
      !version
    ) {
      throw new Error(`Invalid helper identity: ${app}`);
    }
    return { build: Number(build), version };
  }

  async function identity(app: string) {
    await verify(app);
    return { cdhash: await codeHash(app), ...(await bundleVersion(app)) };
  }

  async function syncBundle(hasExisting: boolean, lockFd: number) {
    const template = await identity(templatePath);
    const matches = (other: typeof template) =>
      other.cdhash === template.cdhash &&
      other.build === template.build &&
      other.version === template.version;
    if (hasExisting) {
      const plist = await fs
        .lstat(join(stagedPath, "Contents/Info.plist"))
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return undefined;
        });
      if (plist) {
        const { build } = await bundleVersion(stagedPath);
        if (build >= template.build) {
          try {
            await verify(stagedPath);
            await makeReadable(stagedPath);
            return;
          } catch (error) {
            if (build > template.build) throw error;
          }
        }
      } else if ((await codeHash(join(stagedPath, executable))) !== template.cdhash) {
        // The code directory seals Info.plist. Only its original signed template can restore it.
        throw new Error("Cannot establish the installed helper build");
      }
    }
    const tempDir = await fs.mkdtemp(join(parent, stagingPrefix));
    try {
      const copy = join(tempDir, APP_NAME);
      await execFile("/usr/bin/ditto", [templatePath, copy]);
      await makeReadable(copy);
      if (!matches(await identity(copy))) {
        throw new Error("Copied helper identity differs from the template");
      }
      if (publish) await publish(copy, stagedPath, hasExisting);
      else if (!hasExisting) await files.rename(copy, stagedPath);
      else {
        // The child inherits the Darwin flock and can finish the swap even if this host exits.
        const child = spawn(join(copy, executable), ["--publish-staged-upgrade"], {
          stdio: ["ignore", "ignore", "ignore", lockFd],
          timeout: options.commandTimeoutMs ?? 15_000,
          killSignal: "SIGKILL",
        });
        const [code, signal] = await once(child, "exit");
        if (code !== 0) throw new Error(`Could not publish helper: ${signal ?? code}`);
      }
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch((error) => {
        log.warn(`Could not clean up ${tempDir}: ${error}`);
      });
    }
  }

  await fs.mkdir(parent, { mode: 0o755 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const parentInfo = await ownedDirectory(parent);
  if ((parentInfo.mode & 0o7777) !== 0o755) await fs.chmod(parent, 0o755);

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
    const existing = await fs.lstat(stagedPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (existing && (!existing.isDirectory() || existing.uid !== uid)) {
      throw new Error(`Unsafe helper directory: ${stagedPath}`);
    }

    try {
      await syncBundle(Boolean(existing), handle.fd);
    } catch (error) {
      if (!existing) throw error;
      try {
        await verify(stagedPath);
        await makeReadable(stagedPath);
      } catch (cause) {
        throw new Error(`${error} (existing copy: ${cause})`);
      }
      log.warn(
        `Could not stage the Computer Use helper. Using the signed copy at ${stagedPath}: ${error}`,
      );
    }

    const now = Date.now();
    for (const name of await fs.readdir(parent)) {
      if (!name.startsWith(stagingPrefix) && !name.startsWith(backupPrefix)) continue;
      const entryPath = join(parent, name);
      try {
        const info = await fs.lstat(entryPath);
        if (info.isDirectory() && info.uid === uid && now - info.mtimeMs >= staleCleanupMs) {
          await fs.rm(entryPath, { recursive: true, force: true });
        }
      } catch (error) {
        log.warn(`Could not clean up ${entryPath}: ${error}`);
      }
    }

    if (templatePath !== stagedPath) {
      await execFile(lsregister, ["-u", templatePath]).catch((error) =>
        log.warn(`lsregister -u ${templatePath}: ${error}`),
      );
    }
    await execFile(lsregister, ["-f", stagedPath]);
    return true;
  } finally {
    lock?.close();
    await handle.close();
  }
}

import { execFile as nodeExecFile } from "node:child_process";
import { constants } from "node:fs";
import * as files from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  APP_NAME,
  HELPER_EXECUTABLE,
  HELPER_REQUIREMENT,
  helperHome,
  stagedHelperPath,
} from "./paths.js";

const lsregister =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const stagingPrefix = ".Rome Computer Use.staging-";
const backupPrefix = ".Rome Computer Use.old-";
const defaultStaleCleanupMs = 5 * 60_000;

const execFileAsync = promisify(nodeExecFile);

/** Moves a finished copy to the staged path. `replace` says whether a copy is already there. */
export type PublishBundle = (
  source: string,
  destination: string,
  replace: boolean,
) => void | Promise<void>;

export type RunTool = (
  tool: string,
  args: string[],
  options: { timeout: number; killSignal: "SIGKILL"; encoding: "utf8" },
) => Promise<{ stdout: string; stderr: string }>;

export interface StagingOptions {
  /** The helper this program ships, copied to the staged path. Without it, only a staged copy runs. */
  templatePath?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  fs?: Pick<
    typeof files,
    "access" | "chmod" | "lstat" | "mkdir" | "mkdtemp" | "readdir" | "rename" | "rm"
  >;
  execFile?: RunTool;
  publish?: PublishBundle;
  commandTimeoutMs?: number;
  staleCleanupMs?: number;
  log: { warn(message: string): void; error(message: string): void };
}

export interface StagedHelper {
  path: string;
  /** The staged copy changed in this run, so a running helper is an older build. */
  replaced: boolean;
}

/** The helper inside this package's optional platform package, if it is installed. */
export function packagedHelperPath(): string | undefined {
  // esbuild replaces import.meta with an empty object in Desktop's CJS bundle.
  if (typeof import.meta.url !== "string") return;
  try {
    const manifest = createRequire(import.meta.url).resolve(
      "@rome-os/node-core-darwin-arm64/package.json",
    );
    return join(dirname(manifest), "dist", "native", APP_NAME);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") throw error;
  }
}

// Concurrent calls in the same process share one staging run.
const staging = new Map<string, Promise<StagedHelper>>();

/**
 * Copies the template helper to `~/.rome-computer-use` unless the staged copy is the same or a
 * higher build, so the Rome app and the command line never downgrade each other's helper. Rejects
 * when no signed copy is left at the staged path.
 */
export function stageHelper(options: StagingOptions): Promise<StagedHelper> {
  if ((options.platform ?? process.platform) !== "darwin")
    return Promise.reject(new Error("The Computer Use helper runs on macOS"));
  const path = stagedHelperPath(options.homeDir);
  const active = staging.get(path);
  if (active) return active;
  const result = syncHelper(options, path).finally(() => staging.delete(path));
  staging.set(path, result);
  return result;
}

/** Swaps without a moment where the staged path is missing when the caller can, by two renames otherwise. */
async function renamePublish(
  fs: NonNullable<StagingOptions["fs"]>,
  source: string,
  destination: string,
  replace: boolean,
): Promise<void> {
  if (!replace) {
    await fs.rename(source, destination);
    return;
  }
  const previous = join(dirname(source), "previous");
  await fs.rename(destination, previous);
  try {
    await fs.rename(source, destination);
  } catch (error) {
    await fs.rename(previous, destination);
    throw error;
  }
}

function buildNumber(value: unknown): number | undefined {
  return typeof value === "string" && /^\d{1,15}$/.test(value) ? Number(value) : undefined;
}

async function syncHelper(options: StagingOptions, stagedPath: string): Promise<StagedHelper> {
  const { templatePath, log, fs = files } = options;
  const publish =
    options.publish ??
    ((source: string, destination: string, replace: boolean) =>
      renamePublish(fs, source, destination, replace));
  const parent = helperHome(options.homeDir);
  const uid = process.getuid!();
  const staleCleanupMs = options.staleCleanupMs ?? defaultStaleCleanupMs;

  function execFile(tool: string, args: string[]) {
    return (options.execFile ?? execFileAsync)(tool, args, {
      timeout: options.commandTimeoutMs ?? (tool === "/usr/bin/ditto" ? 30_000 : 15_000),
      killSignal: "SIGKILL",
      encoding: "utf8",
    });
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
    const binary = join(app, HELPER_EXECUTABLE);
    if (!(await fs.lstat(binary)).isFile()) {
      throw new Error(`Invalid helper executable: ${binary}`);
    }
    await fs.access(binary, constants.X_OK);
    await execFile("/usr/bin/codesign", [
      "--verify",
      "--deep",
      "--strict",
      `-R=${HELPER_REQUIREMENT}`,
      app,
    ]);
  }

  async function identity(app: string) {
    await verify(app);
    const plist = await execFile("/usr/bin/plutil", [
      "-convert",
      "json",
      "-o",
      "-",
      join(app, "Contents/Info.plist"),
    ]);
    const { CFBundleVersion, CFBundleShortVersionString: version } = JSON.parse(plist.stdout);
    const build = buildNumber(CFBundleVersion);
    if (build === undefined || typeof version !== "string" || !version) {
      throw new Error(`Invalid helper identity: ${app}`);
    }
    return { build, version };
  }

  /** Whether the staged copy is signed and at least as new as the template. */
  async function keepStaged(templateBuild: number) {
    try {
      const staged = await identity(stagedPath);
      if (staged.build < templateBuild) return false;
      await makeReadable(stagedPath);
      return true;
    } catch {
      return false;
    }
  }

  async function copyTemplate(
    templatePath: string,
    template: { build: number; version: string },
    hasExisting: boolean,
  ) {
    const tempDir = await fs.mkdtemp(join(parent, stagingPrefix));
    try {
      const copy = join(tempDir, APP_NAME);
      // A template inside a downloaded app carries the quarantine flag, which would make
      // Gatekeeper ask about the helper on its first start. `ditto --noqtn` keeps it on macOS 26,
      // so the copy also drops it explicitly.
      await execFile("/usr/bin/ditto", ["--noqtn", templatePath, copy]);
      await execFile("/usr/bin/xattr", ["-dr", "com.apple.quarantine", copy]);
      await makeReadable(copy);
      const copied = await identity(copy);
      if (copied.build !== template.build || copied.version !== template.version) {
        throw new Error("Copied helper identity differs from the template");
      }
      await publish(copy, stagedPath, hasExisting);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch((error) => {
        log.warn(`Could not clean up ${tempDir}: ${error}`);
      });
    }
  }

  await fs.mkdir(parent, { mode: 0o755 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const parentInfo = await fs.lstat(parent);
  if (!parentInfo.isDirectory() || parentInfo.uid !== uid)
    throw new Error(`Unsafe helper directory: ${parent}`);
  if ((parentInfo.mode & 0o7777) !== 0o755) await fs.chmod(parent, 0o755);

  const existing = await fs.lstat(stagedPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing && (!existing.isDirectory() || existing.uid !== uid)) {
    throw new Error(`Unsafe helper directory: ${stagedPath}`);
  }

  let replaced = false;
  try {
    if (!templatePath) throw new Error("This program ships no Computer Use helper");
    const template = await identity(templatePath);
    if (!existing || !(await keepStaged(template.build))) {
      await copyTemplate(templatePath, template, Boolean(existing));
      replaced = true;
    }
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

  // LaunchServices names and draws the helper in System Settings from the staged copy only.
  if (templatePath)
    await execFile(lsregister, ["-u", templatePath]).catch((error) =>
      log.warn(`lsregister -u ${templatePath}: ${error}`),
    );
  await execFile(lsregister, ["-f", stagedPath]);
  return { path: stagedPath, replaced };
}

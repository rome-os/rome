import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { APP_NAME, helperInterruption, stagedHelperPath, verifyHelperBundle } from "./launch.js";
import { stageComputerUseHelper } from "./staging.js";
import { ComputerUseError } from "./protocol.js";

interface DiscoveryOptions {
  platform: NodeJS.Platform;
  applications: string[];
  envPath?: string;
  bundledAppPath?: string;
  strictBundledAppPath?: boolean;
  stagedAppPath?: string | null;
  platformApp?: () => string | undefined;
  verifyBundle?: typeof verifyHelperBundle;
  stage?: typeof stageComputerUseHelper;
}

export { stagedHelperPath };

export function hasStagedHelperDirectory(path: string): boolean {
  if (!isAbsolute(path)) return false;
  const parent = dirname(path);
  const uid = process.getuid?.();
  try {
    return [parent, path].every((dir) => {
      const info = lstatSync(dir, { throwIfNoEntry: false });
      return info?.isDirectory() && (uid === undefined || info.uid === uid);
    });
  } catch {
    return false;
  }
}

function hasUsableStagedHelper(path: string): boolean {
  if (!hasStagedHelperDirectory(path)) return false;
  try {
    const contents = lstatSync(join(path, "Contents"), { throwIfNoEntry: false });
    const macOS = lstatSync(join(path, "Contents", "MacOS"), { throwIfNoEntry: false });
    const executable = join(path, "Contents", "MacOS", "RomeComputerUse");
    const binary = lstatSync(executable, { throwIfNoEntry: false });
    const plist = lstatSync(join(path, "Contents", "Info.plist"), { throwIfNoEntry: false });
    if (
      !contents?.isDirectory() ||
      !macOS?.isDirectory() ||
      !binary?.isFile() ||
      !plist?.isFile()
    ) {
      return false;
    }
    accessSync(executable, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolvePlatformApp(): string | undefined {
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

function helperSource({
  platform = process.platform,
  applications = ["/Applications", join(homedir(), "Applications")],
  envPath = process.env.ROME_NODE_COMPUTER_USE_HELPER,
  bundledAppPath,
  strictBundledAppPath = false,
  stagedAppPath,
  platformApp = resolvePlatformApp,
}: Partial<DiscoveryOptions>): { path: string; template?: string } {
  if (platform !== "darwin") throw new ComputerUseError("computer_use_unsupported_platform");
  if (strictBundledAppPath) {
    if (bundledAppPath && hasUsableStagedHelper(bundledAppPath)) return { path: bundledAppPath };
    throw new ComputerUseError("computer_use_helper_missing");
  }

  function installed(path: string): string | undefined {
    if (!isAbsolute(path) || path.includes("\0")) {
      throw new ComputerUseError("invalid_helper_bundle");
    }
    try {
      if (statSync(path).isDirectory()) return path;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new ComputerUseError("invalid_helper_bundle", { cause });
    }
    throw new ComputerUseError("invalid_helper_bundle");
  }

  const stagePath = () => (stagedAppPath === undefined ? stagedHelperPath() : stagedAppPath);
  function source(app: string) {
    const destination = stagePath();
    return destination && destination !== app
      ? { path: destination, template: app }
      : { path: app };
  }

  if (envPath !== undefined) {
    const app = installed(envPath);
    if (app) return source(app);
    throw new ComputerUseError("computer_use_helper_missing");
  }
  if (bundledAppPath !== undefined) {
    const app = installed(bundledAppPath);
    if (app) return source(app);
  }
  const optionalApp = platformApp();
  if (optionalApp !== undefined) {
    const app = installed(optionalApp);
    if (app) return source(app);
  }
  for (const directory of applications) {
    const app = installed(join(directory, APP_NAME));
    if (app) return source(app);
  }
  const staged = stagePath();
  if (staged && hasUsableStagedHelper(staged)) return { path: staged };
  throw new ComputerUseError("computer_use_helper_missing");
}

export function findInstalledHelper(options: Partial<DiscoveryOptions> = {}): string {
  const { path, template } = helperSource(options);
  return template && !hasUsableStagedHelper(path) ? template : path;
}

export async function discoverHelper(options: Partial<DiscoveryOptions> = {}): Promise<string> {
  const { verifyBundle } = options;
  if ((options.platform ?? process.platform) !== "darwin")
    throw new ComputerUseError("computer_use_unsupported_platform");
  const source = options.strictBundledAppPath
    ? { path: options.bundledAppPath, template: undefined }
    : helperSource(options);
  const { path } = source;
  if (!path || (options.strictBundledAppPath && !hasStagedHelperDirectory(path))) {
    throw new ComputerUseError("computer_use_helper_missing");
  }
  if (source.template) {
    const ready = await (options.stage ?? stageComputerUseHelper)({
      templatePath: source.template,
      stagedPath: path,
      platform: options.platform,
      log: console,
    });
    if (!ready) throw new ComputerUseError("computer_use_helper_missing");
  }
  if (!options.strictBundledAppPath && !verifyBundle) return path;
  const signal = AbortSignal.timeout(5000);
  try {
    await (verifyBundle ?? verifyHelperBundle)(path, signal);
    signal.throwIfAborted();
    return path;
  } catch (cause) {
    const interruption = signal.aborted ? "request_timeout" : helperInterruption(cause);
    throw new ComputerUseError(interruption ?? "computer_use_helper_missing", { cause });
  }
}

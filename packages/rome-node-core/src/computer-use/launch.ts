import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { addAbortListener, once } from "node:events";
import {
  accessSync,
  type BigIntStats,
  constants,
  lstatSync,
  readdirSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative as relativePath, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { isRecord } from "../actions.js";
import { helperSocketPath, startHelperAgent } from "./launch-agent.js";
import { isComputerUseOptedIn } from "./opt-in.js";
import { ComputerUseError } from "./protocol.js";
import { APP_NAME, stagedHelperPath } from "./shared-helper.js";
export { APP_NAME, stagedHelperPath } from "./shared-helper.js";

export const MIN_AGENT_BUILD = 8;
const EXECUTABLE = "Contents/MacOS/RomeComputerUse";
export const RELEASE_SIGNING_REQUIREMENT =
  'anchor apple generic and identifier "com.rome.computer-use" and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = "4YWXB26F39"';
const SOCKET_PATH_LIMIT = 103;
const POLL_INTERVAL_MS = 25;
const run = promisify(execFile);

interface LaunchContext {
  appPath?: string;
  socketPath: string;
  signal: AbortSignal;
}

export interface LaunchOptions {
  blockedPages?: string[];
  appPath?: string;
  signal?: AbortSignal;
  /** The shared helper socket. Defaults to the one of this Mac user. */
  socketPath?: string;
  startupTimeoutMs?: number;
  verifyBundle?: (appPath: string, signal: AbortSignal) => void | Promise<void>;
  /** Starts the helper when no helper answers. Defaults to kickstarting the launch agent. */
  launcher?: (context: LaunchContext) => void | Promise<void>;
}

export type PermissionSetupPane = "accessibility" | "screen-recording" | "all";

export interface PermissionSetupOptions {
  appPath: string;
  pane?: PermissionSetupPane;
  locale?: string;
  signal?: AbortSignal;
  startupTimeoutMs?: number;
  verifyBundle?: LaunchOptions["verifyBundle"];
  launcher?: (args: string[], signal: AbortSignal) => void | Promise<void>;
}

function stat(path: string): BigIntStats | undefined {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function sameInode(before: BigIntStats, after: BigIntStats | undefined): boolean {
  return before.dev === after?.dev && before.ino === after.ino;
}

function privateMode(info: BigIntStats, uid: number, mode: bigint): boolean {
  return info.uid === BigInt(uid) && (info.mode & 0o7777n) === mode;
}

/** Reads the signed bundle's numeric CFBundleVersion from an XML or binary Info.plist. */
async function helperBuild(appPath: string, signal: AbortSignal): Promise<number | undefined> {
  const path = join(appPath, "Contents", "Info.plist");
  try {
    const plist = await readFile(path, { signal });
    const value =
      plist.subarray(0, 8).toString() === "bplist00"
        ? (
            await run("/usr/bin/plutil", ["-extract", "CFBundleVersion", "raw", "-o", "-", path], {
              signal,
            })
          ).stdout.trim()
        : /<key>CFBundleVersion<\/key>\s*<string>(\d{1,15})<\/string>/.exec(plist.toString())?.[1];
    return value && /^\d{1,15}$/.test(value) ? Number(value) : undefined;
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

export async function untilAbort<T>(
  runOperation: () => T | Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
  });
  const listener = addAbortListener(signal, abort);
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return runOperation();
      }),
      stopped,
    ]);
  } finally {
    listener[Symbol.dispose]();
  }
}

async function verifySignedBundle(appPath: string, signal: AbortSignal): Promise<void> {
  await run(
    "/usr/bin/codesign",
    ["--verify", "--deep", "--strict", `-R=${RELEASE_SIGNING_REQUIREMENT}`, appPath],
    { signal },
  );
}

export async function verifyHelperBundle(
  path: string,
  signal: AbortSignal,
  verify: NonNullable<LaunchOptions["verifyBundle"]> = verifySignedBundle,
): Promise<string> {
  try {
    const appPath = realpathSync(path);
    const executable = join(appPath, EXECUTABLE);
    if (
      // The staged path must not redirect LaunchServices back inside Rome.app.
      (basename(dirname(path)) === ".rome-computer-use" &&
        appPath !== stagedHelperPath(realpathSync(dirname(dirname(path))))) ||
      basename(appPath) !== APP_NAME ||
      !stat(appPath)?.isDirectory() ||
      !stat(executable)?.isFile() ||
      realpathSync(executable) !== executable
    ) {
      throw new Error("The helper app or its executable is missing");
    }
    accessSync(executable, constants.X_OK);
    await untilAbort(() => verify(appPath, signal), signal);
    return appPath;
  } catch (cause) {
    throw new ComputerUseError("invalid_helper_bundle", { cause });
  }
}

async function readOptionalFile(path: string, signal: AbortSignal): Promise<string> {
  try {
    return await readFile(path, { encoding: "utf8", signal });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
    throw error;
  }
}

const SETUP_FAILURE_CODES = new Set([
  "invalid_request",
  "desktop_disabled",
  "console_unavailable",
  "permission_setup_unavailable",
]);

function helperSetupFailure(output: string): ComputerUseError | undefined {
  for (const line of output.split(/\r?\n/)) {
    const code = line.trim();
    if (!SETUP_FAILURE_CODES.has(code)) continue;
    if (
      code === "invalid_request" ||
      code === "desktop_disabled" ||
      code === "console_unavailable"
    ) {
      return new ComputerUseError(code);
    }
    return new ComputerUseError("internal_error", { cause: new Error(code) });
  }
  return undefined;
}

export async function launchPermissionSetup(options: PermissionSetupOptions): Promise<void> {
  if (!options.launcher && process.platform !== "darwin") {
    throw new ComputerUseError("computer_use_unsupported_platform");
  }
  const waitMs = options.startupTimeoutMs ?? 2500;
  const timeout = AbortSignal.timeout(Math.max(5000, waitMs + 2500));
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const app = await untilAbort(
    () => verifyHelperBundle(options.appPath, signal, options.verifyBundle),
    signal,
  );
  const directory = await mkdtemp(join(tmpdir(), "rome-cu-setup-"));
  const stdoutPath = join(directory, "stdout.txt");
  const stderrPath = join(directory, "stderr.txt");
  const args = [
    "-n",
    "--stdout",
    stdoutPath,
    "--stderr",
    stderrPath,
    "-a",
    app,
    "--args",
    "--setup-permissions",
  ];
  if (options.pane !== undefined) args.push(options.pane);
  if (options.locale !== undefined) args.push("--locale", options.locale);
  const launch =
    options.launcher ??
    (async (launchArgs, launchSignal) => {
      await run("/usr/bin/open", launchArgs, { signal: launchSignal });
    });
  try {
    await untilAbort(() => launch(args, signal), signal);
    const deadline = Date.now() + waitMs;
    while (true) {
      signal.throwIfAborted();
      const stdout = await readOptionalFile(stdoutPath, signal);
      if (stdout.split(/\r?\n/).includes("ready")) return;
      const stderr = await readOptionalFile(stderrPath, signal);
      const failure = helperSetupFailure(stderr);
      if (failure) throw failure;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        if (stderr.trim()) {
          throw new ComputerUseError("internal_error", { cause: new Error(stderr.trim()) });
        }
        throw new ComputerUseError("startup_timeout");
      }
      await delay(Math.min(POLL_INTERVAL_MS, remaining), undefined, { signal });
    }
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

function bundleFingerprint(app: string, signal: AbortSignal) {
  const hash = createHash("sha256");
  let cacheable = true;
  function visit(relative: string): void {
    signal.throwIfAborted();
    const path = join(app, relative);
    const info = lstatSync(path, { bigint: true });
    if (relative === "") {
      const uid = process.getuid?.();
      cacheable =
        info.isDirectory() &&
        (info.mode & 0o022n) === 0n &&
        (info.uid === 0n || (uid !== undefined && info.uid === BigInt(uid)));
    }
    let target: string | undefined;
    let resolved: string | undefined;
    if (info.isSymbolicLink()) {
      target = readlinkSync(path);
      try {
        resolved = realpathSync(path);
        const location = relativePath(app, resolved);
        if (
          !location ||
          isAbsolute(location) ||
          location === ".." ||
          location.startsWith(`..${sep}`)
        )
          cacheable = false;
      } catch {
        cacheable = false;
      }
    }
    hash.update(
      JSON.stringify([
        relative,
        String(info.mode),
        String(info.uid),
        String(info.dev),
        String(info.ino),
        String(info.size),
        String(info.mtimeNs),
        String(info.ctimeNs),
        target,
        resolved,
      ]),
    );
    if (info.isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        visit(join(relative, name));
      }
    }
  }
  visit("");
  const snapshot = hash.digest("hex");
  return { snapshot, fingerprint: cacheable ? snapshot : undefined };
}

export function createProbeBundleVerifier({
  verify = verifySignedBundle,
  now = () => performance.now(),
  ttlMs = 300_000,
}: {
  verify?: LaunchOptions["verifyBundle"];
  now?: () => number;
  ttlMs?: number;
} = {}) {
  const verified = new Map<string, { fingerprint: string; expiresAt: number }>();
  async function verifyPath(path: string, signal: AbortSignal) {
    let snapshot: string | undefined;
    const app = await verifyHelperBundle(path, signal, async (appPath, verifySignal) => {
      const before = bundleFingerprint(appPath, verifySignal);
      snapshot = before.snapshot;
      const cached = verified.get(appPath);
      if (cached && cached.fingerprint === before.fingerprint && now() < cached.expiresAt) return;
      verified.delete(appPath);
      await verify(appPath, verifySignal);
      if (bundleFingerprint(appPath, verifySignal).snapshot !== snapshot)
        throw new Error("The helper bundle changed during signature verification");
      verifySignal.throwIfAborted();
      if (!before.fingerprint) return;
      verified.set(appPath, { fingerprint: before.fingerprint, expiresAt: now() + ttlMs });
      if (verified.size > 32) verified.delete(verified.keys().next().value!);
    });
    return { app, snapshot };
  }
  return {
    verifyPath,
    invalidate: (app: string) => verified.delete(app),
  };
}

const probeBundleVerifier = createProbeBundleVerifier();

export async function verifyProbeBundle(path: string, signal: AbortSignal): Promise<string> {
  return (await probeBundleVerifier.verifyPath(path, signal)).app;
}

export function helperInterruption(cause: unknown) {
  if (cause instanceof ComputerUseError) {
    if (cause.code === "request_timeout" || cause.code === "request_aborted") return cause.code;
    cause = cause.cause;
  }
  if (!isRecord(cause)) return;
  if (cause.name === "TimeoutError" || cause.code === "ETIMEDOUT") return "request_timeout";
  if (cause.name === "AbortError" || cause.code === "ABORT_ERR") return "request_aborted";
}

export async function probeHelperPermissions(path: string): Promise<boolean | undefined> {
  if (!isComputerUseOptedIn()) return;
  const signal = AbortSignal.timeout(2500);
  const directory = await mkdtemp(join(tmpdir(), "rome-cu-permissions-"));
  const output = join(directory, "permissions.json");
  try {
    const { app, snapshot } = await probeBundleVerifier.verifyPath(path, signal);
    const args = ["-n", "-g", "-j", "-W", "--stdout", output, "--stderr", "/dev/null"];
    args.push("-a", app, "--args", "--check-permissions");
    // Direct execution can inherit the host's TCC identity. LaunchServices checks the app.
    if (!isComputerUseOptedIn()) return;
    await run("/usr/bin/open", args, { signal }).catch((cause) => {
      if (helperInterruption(cause)) throw cause;
      // A short-lived app can exit before open registers its wait, with valid output.
    });
    signal.throwIfAborted();
    const permissions = await readOptionalFile(output, signal);
    // LaunchServices opens by path, so a replacement during the probe makes its output ambiguous.
    let unchanged = false;
    try {
      unchanged =
        realpathSync(path) === app && bundleFingerprint(app, signal).snapshot === snapshot;
    } catch {
      signal.throwIfAborted();
      // The bundle or its link can disappear during the probe.
    }
    if (!unchanged) {
      probeBundleVerifier.invalidate(app);
      return;
    }
    const result: unknown = JSON.parse(permissions);
    if (
      isRecord(result) &&
      typeof result.accessibility === "boolean" &&
      typeof result.screenRecording === "boolean"
    ) {
      return result.accessibility && result.screenRecording;
    }
  } catch (cause) {
    signal.throwIfAborted();
    throw cause;
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

interface HelperPermissionCheck {
  result: boolean | undefined;
  checkedAt: number;
}

export interface HelperPermissionCache {
  peek(path: string, ttlMs?: number): HelperPermissionCheck | undefined;
  check(
    path: string,
    options?: { ttlMs?: number; force?: boolean; forceCooldownMs?: number },
  ): Promise<boolean | undefined>;
  /** With retainResult, peek(path) can read the last definite result while check(path) probes again. */
  invalidate(path?: string, options?: { retainResult?: boolean }): void;
  onChange(listener: () => void): () => void;
}

export const HELPER_PERMISSION_TTL_MS = 30_000;

/** Shares permission probes by bundle path and retains the last result during revalidation. */
export function createHelperPermissionCache({
  probe = probeHelperPermissions,
  now = Date.now,
}: {
  probe?: typeof probeHelperPermissions;
  now?: () => number;
} = {}): HelperPermissionCache {
  const entries = new Map<
    string,
    {
      checked?: HelperPermissionCheck;
      stale?: boolean;
      pending?: Promise<boolean | undefined>;
      retryAfter?: number;
    }
  >();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };

  return {
    peek(path, ttlMs = Infinity) {
      const entry = entries.get(path);
      const checked = entry?.checked;
      const at = now();
      // A brief retry delay also spares callers another bundle discovery.
      return checked &&
        (((!entry.stale || ttlMs === Infinity) && at - checked.checkedAt < ttlMs) ||
          at < (entry.retryAfter ?? -Infinity))
        ? checked
        : undefined;
    },
    check(path, { ttlMs = HELPER_PERMISSION_TTL_MS, force = false, forceCooldownMs = 2_000 } = {}) {
      const entry = entries.get(path) ?? {};
      if (entry.pending) return entry.pending;
      const { checked } = entry;
      const at = now();
      if (
        checked &&
        (at < (entry.retryAfter ?? -Infinity) ||
          (!entry.stale && at - checked.checkedAt < (force ? forceCooldownMs : ttlMs)))
      ) {
        return Promise.resolve(checked.result);
      }
      entries.set(path, entry);
      entry.pending = Promise.resolve()
        .then(() => (entries.get(path) === entry ? probe(path) : undefined))
        .then(
          (result) => ({ result, interrupted: false }),
          (cause) => ({ result: undefined, interrupted: Boolean(helperInterruption(cause)) }),
        )
        .then(({ result, interrupted }) => {
          // Invalidation detaches the entry so queued and late probes cannot repopulate it.
          if (entries.get(path) === entry) {
            const completedAt = now();
            if (interrupted) {
              entry.retryAfter = completedAt + 2_000;
              entry.checked ??= { result: undefined, checkedAt: -Infinity };
            } else {
              entry.stale = false;
              entry.retryAfter = undefined;
              entry.checked = { result, checkedAt: completedAt };
            }
            entry.pending = undefined;
            notify();
            return entry.checked.result;
          }
          return result;
        });
      return entry.pending;
    },
    invalidate(path, { retainResult = false } = {}) {
      if (path !== undefined) {
        const entry = entries.get(path);
        if (!entry) return;
        if (retainResult && entry.checked?.result !== undefined)
          entries.set(path, { checked: entry.checked, stale: true });
        else entries.delete(path);
      } else {
        if (!entries.size) return;
        entries.clear();
      }
      notify();
    },
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

async function connect(socketPath: string, signal: AbortSignal): Promise<Socket | undefined> {
  signal.throwIfAborted();
  const socket = createConnection(socketPath);
  try {
    await once(socket, "connect", { signal });
    return socket;
  } catch (error) {
    socket.destroy();
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ECONNREFUSED")
    )
      return;
    throw error;
  }
}

/**
 * Connects to this Mac user's one helper, starting it first when no helper answers.
 *
 * Any process of the user can reach the socket. Its folder must be the user's own with mode
 * 0700 and the socket mode 0600, so another user cannot reach it or put another socket there.
 */
export async function launchHelper(options: LaunchOptions, kickstart = false) {
  const uid = process.getuid?.();
  if (uid === undefined || (!options.launcher && process.platform !== "darwin")) {
    throw new ComputerUseError("socket_unavailable");
  }
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), options.startupTimeoutMs ?? 10_000);
  const signal = options.signal
    ? AbortSignal.any([options.signal, deadline.signal])
    : deadline.signal;
  let socket: Socket | undefined;
  try {
    signal.throwIfAborted();
    const appPath = options.appPath
      ? await verifyHelperBundle(options.appPath, signal, options.verifyBundle)
      : undefined;
    if (!appPath && !options.launcher) throw new ComputerUseError("invalid_helper_bundle");
    signal.throwIfAborted();
    const socketPath = options.socketPath ?? helperSocketPath();
    if (Buffer.byteLength(socketPath) > SOCKET_PATH_LIMIT) {
      throw new ComputerUseError("socket_path_limit");
    }
    const directory = dirname(socketPath);
    const inspectSocket = () => {
      const dir = stat(directory);
      // The helper makes its folder when it first starts.
      if (!dir) return undefined;
      if (
        !dir.isDirectory() ||
        !privateMode(dir, uid, 0o700n) ||
        realpathSync(directory) !== directory
      ) {
        throw new ComputerUseError("unsafe_state_directory");
      }
      const info = stat(socketPath);
      if (info && (!info.isSocket() || !privateMode(info, uid, 0o600n))) {
        throw new ComputerUseError("socket_unavailable");
      }
      return info;
    };
    const start =
      options.launcher ??
      (async () => {
        await startHelperAgent({});
      });
    const build = appPath ? await helperBuild(appPath, signal) : undefined;

    if (appPath && (build ?? 0) < MIN_AGENT_BUILD)
      throw new ComputerUseError("unsupported_version");
    if (!options.launcher && appPath !== stagedHelperPath())
      throw new ComputerUseError("invalid_helper_bundle");

    // A running helper answers at once. Otherwise start it and retry while it comes up, or
    // while a helper that was idling out exits.
    let nextStart = 0;
    if (kickstart) {
      inspectSocket();
      await untilAbort(() => start({ appPath, socketPath, signal }), signal);
      nextStart = performance.now() + 1000;
    }
    while (!signal.aborted) {
      const before = inspectSocket();
      if (before) {
        socket = await connect(socketPath, signal);
        if (socket) {
          if (sameInode(before, inspectSocket())) return { socket, build };
          socket.destroy();
          socket = undefined;
        }
      }
      if (performance.now() >= nextStart) {
        await untilAbort(() => start({ appPath, socketPath, signal }), signal);
        nextStart = performance.now() + 1000;
      }
      await delay(POLL_INTERVAL_MS, undefined, { signal });
    }
    throw signal.reason;
  } catch (cause) {
    socket?.destroy();
    if (options.signal?.aborted) throw new ComputerUseError("request_aborted");
    if (deadline.signal.aborted) throw new ComputerUseError("startup_timeout");
    if (cause instanceof ComputerUseError) throw cause;
    throw new ComputerUseError("socket_unavailable", { cause });
  } finally {
    clearTimeout(timer);
  }
}

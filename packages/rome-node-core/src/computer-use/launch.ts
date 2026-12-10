import { execFile, spawn } from "node:child_process";
import { addAbortListener, once } from "node:events";
import { accessSync, constants } from "node:fs";
import type { Socket } from "node:net";
import { release } from "node:os";
import { promisify } from "node:util";
import { isRecord } from "../actions.js";
import { ComputerUseError } from "./protocol.js";

// The Rome Mac app starts the helper as its own child, so macOS checks the app's grants for
// everything the helper does. Started any other way, the helper has the grants of whatever
// started it, so the program itself gives no access.

const run = promisify(execFile);

/** ScreenCaptureKit window capture needs macOS 14 (Darwin 23). */
export function helperSupported(platform = process.platform, darwin = release()): boolean {
  return platform === "darwin" && Number.parseInt(darwin, 10) >= 23;
}

/** Whether the helper program is at `path` and this Mac can run it. */
export function helperAvailable(path: string | undefined): path is string {
  if (!path || !helperSupported()) return false;
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function untilAbort<T>(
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

export interface LaunchOptions {
  helperPath: string;
  signal?: AbortSignal;
  startupTimeoutMs?: number;
}

/**
 * Starts the helper with a socket on its descriptor 3 and returns this end. The helper serves
 * that one connection and exits when it closes, so closing the socket ends the helper.
 */
export async function launchHelper(options: LaunchOptions): Promise<Socket> {
  if (!helperAvailable(options.helperPath))
    throw new ComputerUseError("computer_use_helper_missing");
  const deadline = AbortSignal.timeout(options.startupTimeoutMs ?? 10_000);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const child = spawn(options.helperPath, ["--serve"], {
    stdio: ["ignore", "ignore", "ignore", "pipe"],
  });
  try {
    await untilAbort(() => once(child, "spawn"), signal);
  } catch (cause) {
    child.kill("SIGKILL");
    if (options.signal?.aborted) throw new ComputerUseError("request_aborted");
    if (deadline.aborted) throw new ComputerUseError("startup_timeout");
    throw new ComputerUseError("computer_use_helper_missing", { cause });
  }
  const socket = child.stdio[3] as Socket;
  // The socket closes when the helper exits. A helper that keeps running past its close is stopped.
  socket.once("close", () => {
    if (child.exitCode === null && child.signalCode === null) {
      setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
    }
  });
  child.unref();
  return socket;
}

export type PermissionSetupPane = "accessibility" | "screen-recording" | "all";

export interface PermissionSetupOptions {
  helperPath: string;
  pane?: PermissionSetupPane;
  locale?: string;
  startupTimeoutMs?: number;
}

const SETUP_FAILURES = new Set(["invalid_request", "console_unavailable"]);

/**
 * Opens the permission guide beside System Settings. A guide that is already open comes to the
 * front at the pane instead. Resolves once the guide is on screen.
 */
export async function launchPermissionSetup(options: PermissionSetupOptions): Promise<void> {
  if (!helperAvailable(options.helperPath))
    throw new ComputerUseError("computer_use_helper_missing");
  const args = ["--setup-permissions"];
  if (options.pane !== undefined) args.push(options.pane);
  if (options.locale !== undefined) args.push("--locale", options.locale);
  const child = spawn(options.helperPath, args, { stdio: ["ignore", "pipe", "pipe"] });
  child.unref();
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      finish(new ComputerUseError("startup_timeout"));
    }, options.startupTimeoutMs ?? 5_000);
    function finish(error?: ComputerUseError) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout.removeAllListeners("data");
      child.stdout.destroy();
      child.stderr.destroy();
      if (error) reject(error);
      else resolve();
    }
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.split(/\r?\n/).includes("ready")) finish();
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (cause) =>
      finish(new ComputerUseError("computer_use_helper_missing", { cause })),
    );
    child.once("exit", () => {
      const code = stderr
        .trim()
        .split(/\r?\n/)
        .find((line) => SETUP_FAILURES.has(line.trim()));
      finish(
        code
          ? new ComputerUseError(code as "invalid_request" | "console_unavailable")
          : new ComputerUseError("internal_error", { cause: new Error(stderr.trim() || "exited") }),
      );
    });
  });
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

/**
 * Asks a new helper process whether the Rome Mac app has both grants. A running process can keep
 * a stale answer, so each probe starts a new one. Undefined when the helper cannot answer.
 */
export async function probeHelperPermissions(path: string): Promise<boolean | undefined> {
  if (!helperAvailable(path)) return;
  let stdout: string;
  try {
    ({ stdout } = await run(path, ["--check-permissions"], { timeout: 2500 }));
  } catch (cause) {
    if (isRecord(cause) && cause.killed) throw new ComputerUseError("request_timeout", { cause });
    return;
  }
  try {
    const result: unknown = JSON.parse(stdout);
    if (
      isRecord(result) &&
      typeof result.accessibility === "boolean" &&
      typeof result.screenRecording === "boolean"
    ) {
      return result.accessibility && result.screenRecording;
    }
  } catch {
    // A helper that printed something else gives no answer.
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
  invalidate(path?: string): void;
  onChange(listener: () => void): () => void;
}

export const HELPER_PERMISSION_TTL_MS = 30_000;

/** Shares permission probes by helper path and retains the last result during revalidation. */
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
      return checked && (at - checked.checkedAt < ttlMs || at < (entry.retryAfter ?? -Infinity))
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
          at - checked.checkedAt < (force ? forceCooldownMs : ttlMs))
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
    invalidate(path) {
      if (path !== undefined) {
        if (!entries.delete(path)) return;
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

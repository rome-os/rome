import { randomBytes } from "node:crypto";
import { isRecord, type ActionResponse, type BinaryActionResult } from "../actions.js";
import { ComputerUseBridge } from "./bridge.js";
import { COMPUTER_USE_GUIDE, COMPUTER_USE_USAGE } from "./guide.js";
import {
  createHelperPermissionCache,
  helperAvailable,
  helperInterruption,
  HELPER_PERMISSION_TTL_MS,
  type HelperPermissionCache,
  probeHelperPermissions,
} from "./launch.js";
import {
  ComputerUseError,
  JSON_LIMIT,
  MAX_WINDOW_BUDGET_MS,
  SESSION_API,
  PNG_LIMIT,
  requestParams,
  sessionParams,
  selectionParams,
  sessionId,
  type HelperAccess,
  type AppWindow,
  type Results,
} from "./protocol.js";
import { TreeHistory } from "./tree-diff.js";
import { computerRefusal } from "./refusal.js";

// Design: docs/design/computer-use.md. Rome calls these actions with
// `rome-node device run <device> computer.<operation>`. Nobody approves a call:
// the person grants the Rome Mac app Accessibility and Screen Recording, and the
// device switch turns every remote action off. The person stops an agent by
// stopping its conversation.

/** A session with no call for this long ends. With no session left, the helper ends after it too. */
const IDLE_MS = 3 * 60_000;
const MAX_SESSIONS = 8;
const COLD_PROBE_WAIT_MS = 1500;
const CALL_TIMEOUT_MS = 45_000;
const STARTUP_TIMEOUT_MS = 8000;
const empty = new Uint8Array();

function success(result: unknown, body: Uint8Array = empty): BinaryActionResult {
  return { response: { type: "response", ok: true, result }, body };
}

function failure(code: string, details?: Record<string, unknown>, interrupted = false) {
  return { response: computerRefusal(code, details, interrupted), body: empty };
}

function summary({ window: windowId, title, focused }: AppWindow) {
  return { windowId, title, ...(focused && { focused }) };
}

function projection(
  id: string,
  session: Session,
  windows: Results["bind"]["windows"],
  full = false,
) {
  session.trees.retain(session.observed, windows);
  return {
    apps: [
      {
        session: id,
        bundleId: session.bundleId,
        ...(session.instanceId && { instanceId: session.instanceId }),
        windows: windows.map((w) => ({
          ...summary(w),
          observed: session.observed.has(w.window),
          ...(w.readError && { readError: w.readError }),
          ...(w.tree !== undefined && {
            axTree: session.trees.read(
              w.window,
              w.tree,
              !session.observed.has(w.window) || w.truncated ? "partial" : full ? "full" : "auto",
            ),
            truncated: w.truncated,
          }),
        })),
      },
    ],
  };
}

function appList(windows: Results["windows"]["windows"]) {
  const apps = new Map<
    string,
    {
      appName: string;
      bundleId: string;
      instanceId?: string;
      windows: ReturnType<typeof summary>[];
    }
  >();
  for (const entry of windows) {
    const { bundleId, instanceId } = entry;
    const key = JSON.stringify([bundleId, instanceId]);
    let app = apps.get(key);
    if (!app) {
      app = { appName: entry.appName, bundleId, ...(instanceId && { instanceId }), windows: [] };
      apps.set(key, app);
    }
    app.windows.push(summary(entry));
  }
  return [...apps.values()];
}

function windowResult(
  id: string,
  session: Session,
  {
    binding: _,
    screenshot,
    window,
    windows,
    tree,
    truncated,
    ...progress
  }: Awaited<ReturnType<Bridge["get" | "act"]>>,
  full = false,
): BinaryActionResult {
  const target = { ...window, tree, truncated };
  const states = windows.map((w) => (w.window === window.window ? target : w));
  if (!states.some((w) => w.window === window.window)) states.unshift(target);
  const result = {
    ...projection(id, session, states, full),
    windowId: window.window,
    ...progress,
  };
  if (!screenshot) return success(result);
  const { png, ...descriptor } = screenshot;
  if (png.byteLength > PNG_LIMIT) throw new Refused(failure("output_too_large"));
  return success({ ...result, screenshot: descriptor }, png);
}

function errorCode(cause: unknown): ComputerUseError["code"] {
  return cause instanceof ComputerUseError ? cause.code : "internal_error";
}

/** A call that cannot run, answered as is. */
class Refused extends Error {
  constructor(readonly result: BinaryActionResult) {
    super(result.response.ok ? "refused" : result.response.error.code);
  }
}

/** Helper codes that mean the helper has released the app reservation. */
const endedBinding = new Set<unknown>(["binding_not_found", "binding_unavailable"]);

/**
 * Why a helper connection can end while a call runs: the helper exited or stopped locally, or
 * it missed a hard deadline. That call answers `interrupted` with this code.
 */
type Interruption = "connection_closed" | "request_timeout" | "session_stopped";
const interruptions = new Set<string>(["connection_closed", "request_timeout", "session_stopped"]);

type Bridge = Pick<
  ComputerUseBridge,
  | "initialAccess"
  | "accessStatus"
  | "recheckAccess"
  | "closed"
  | "windows"
  | "bind"
  | "unbind"
  | "readWindows"
  | "get"
  | "act"
  | "close"
  | "onDisconnect"
>;

export interface HelperOptions {
  executionEnabled?: () => boolean;
  computerUseEnabled?: boolean;
  computerUseLocale?: () => string | undefined;
  /** The helper program inside the Rome Mac app. Without it this computer has no window control. */
  helperPath?: string;
  permissionCache?: HelperPermissionCache;
  /**
   * Whether the person asked for Computer Use in the app. Until then nothing checks the grants,
   * because a check on macOS 26 lists the app in System Settings.
   */
  isOptedIn?: () => boolean;
}

interface HostDeps extends HelperOptions {
  /** Whether this Mac can run the helper at the path. */
  available: (path: string | undefined) => boolean;
  probePermissions: typeof probeHelperPermissions;
  coldProbeWaitMs: number;
  launch: (options: Parameters<typeof ComputerUseBridge.launch>[0]) => Promise<Bridge>;
  idleMs: number;
  now: () => number;
}

/**
 * The running helper, a child of the Rome Mac app. It runs while a session is open, or briefly
 * before the first bind, and exits when this connection closes.
 */
interface Helper {
  /** Why the helper connection dropped while a call ran. That call answers `interrupted`. */
  interruption?: Interruption;
  bridge: Bridge;
  appPath: string;
  access: HelperAccess;
  /** Set while no session is open: the helper exits when it fires. */
  timer?: NodeJS.Timeout;
}

interface Session {
  bundleId: string;
  instanceId?: string;
  observed: Set<number>;
  trees: TreeHistory;
  deadline?: number;
  expired?: boolean;
  idleRelease?: Promise<void>;
  binding: string;
  timer?: NodeJS.Timeout;
}

interface Operation {
  /**
   * `onTimeout` receives the deadline error of a helper request still waiting for its reply.
   * A call whose result names state the helper created calls `deliver`, so the result reaches
   * the caller even when the reply came after that deadline.
   */
  run: (
    args: unknown,
    binary: boolean,
    deadline: number,
    onTimeout: (error: ComputerUseError) => void,
    deliver: () => void,
  ) => Promise<BinaryActionResult>;
}

interface PreparedOperation {
  /** Resolves if the audit still holds this reservation at its deadline. */
  auditTimeout: Promise<ActionResponse>;
  run(): Promise<BinaryActionResult>;
  release(): void;
}

export class ComputerUseHost {
  private helper?: Helper;
  private readonly sessions = new Map<string, Session>();
  /** Window calls run one at a time, in arrival order, whichever Rome instance sends them. */
  private queue: Promise<void> = Promise.resolve();
  /** Native cleanup can run while an incoming call waits for its audit write. */
  private helperQueue: Promise<void> = Promise.resolve();
  /** Counts ended connections. Work that began on an earlier one stops at its next wait. */
  private connection = 0;
  private readonly deps: HostDeps;
  private readonly permissionCache: HelperPermissionCache;
  private refreshing?: Promise<void>;

  constructor(deps: Partial<HostDeps> = {}) {
    this.deps = {
      available: helperAvailable,
      probePermissions: probeHelperPermissions,
      coldProbeWaitMs: COLD_PROBE_WAIT_MS,
      launch: (options) => ComputerUseBridge.launch(options),
      idleMs: IDLE_MS,
      now: () => performance.now(),
      ...deps,
    };
    this.permissionCache =
      deps.permissionCache ??
      createHelperPermissionCache({ probe: this.deps.probePermissions, now: this.deps.now });
  }

  private checkExecutionEnabled(): void {
    if (this.deps.executionEnabled?.() === false) throw new Refused(failure("computer_use_off"));
  }

  private isOptedIn() {
    return this.deps.isOptedIn?.() ?? false;
  }

  /** The helper program when this Mac can run it. */
  private helperPath(): string | undefined {
    const path = this.deps.helperPath;
    return path && this.deps.available(path) ? path : undefined;
  }

  private async listWindows(
    helper: Helper,
    application: string | undefined,
    deadline: number,
    onTimeout: (error: ComputerUseError) => void,
  ) {
    const { windows, appBindings } = await helper.bridge.windows(application, {
      onTimeout,
      timeoutMs: this.remaining(deadline),
    });
    this.check(helper);
    // A process may exit between calls. Its reservation ends even when it had no visible windows.
    if (appBindings) {
      for (const [id, session] of this.sessions) {
        if (!appBindings.includes(session.binding)) this.forget(id, session);
      }
    }
    return windows;
  }

  private readWindows(
    id: string,
    selection: number[] | undefined,
    full: boolean,
    deadline: number,
    onTimeout: (error: ComputerUseError) => void,
  ) {
    this.session(id);
    return this.call(false, deadline, (helper) =>
      this.withSession(id, async (session) => {
        const windows = selection?.filter((w) => !session.observed.has(w)) ?? [...session.observed];
        const result = await helper.bridge.readWindows(
          { binding: session.binding, windows, requireAll: selection !== undefined },
          { timeoutMs: this.remaining(deadline), onTimeout },
        );
        this.check(helper);
        this.remaining(deadline);
        const observed = selection ? new Set(selection) : session.observed;
        const reply = success(projection(id, { ...session, observed }, result.windows, full));
        if (Buffer.byteLength(JSON.stringify(reply.response)) > JSON_LIMIT)
          throw new Refused(failure("output_too_large"));
        session.observed = observed;
        return reply;
      }),
    );
  }

  private readonly operations = {
    "computer.getApps": {
      run: async (input, _binary, deadline, onTimeout) => {
        const args = requestParams("windows", input);
        return this.call(true, deadline, async (helper) => {
          const windows = await this.listWindows(helper, args?.application, deadline, onTimeout);
          return success(appList(windows));
        });
      },
    },
    "computer.bind": {
      run: async (input, _binary, deadline, onTimeout, deliver) => {
        const params = requestParams("bind", input);
        // A failed unbind leaves the slot occupied. Recheck it before sending the bind.
        const release = this.pendingReleaseForBind()?.catch(() => {});
        if (release) {
          const connection = this.connection;
          await this.beforeDeadline(deadline, () => release);
          if (connection !== this.connection) throw new ComputerUseError("connection_closed");
        }
        return this.call(true, deadline, async (helper) => {
          if (this.sessions.size >= MAX_SESSIONS) {
            const windows = await this.listWindows(helper, undefined, deadline, onTimeout);
            const target = windows.find(
              (entry) =>
                entry.bundleId === params.bundleId && entry.instanceId === params.instanceId,
            );
            if (target?.ownership === "mine" || target?.ownership === "other")
              throw new ComputerUseError("app_in_use");
            if (this.sessions.size >= MAX_SESSIONS) throw new ComputerUseError("too_many_sessions");
          }
          const revision = helper.access.revision;
          const bound = await helper.bridge
            .bind(params, { onTimeout, timeoutMs: this.remaining(deadline) })
            .catch((cause: unknown) => {
              if (errorCode(cause) === "busy")
                throw new ComputerUseError("device_sessions_full", { cause });
              throw cause;
            });
          this.check(helper);
          const access = helper.access;
          if (revision !== access.revision || access.status !== "authorized") {
            // A new revision after authorization means a grant went away, even if it has
            // returned. Closing this connection releases any binding behind the late reply.
            this.closeHelper();
            throw new Refused(
              access.status === "authorized"
                ? failure("session_expired")
                : failure("needs_system_permission", { missing: access.missing }),
            );
          }
          const id = "s" + randomBytes(12).toString("base64url");
          const { binding, bundleId, instanceId, windows } = bound;
          const session: Session = {
            binding,
            bundleId,
            instanceId,
            trees: new TreeHistory(this.deps.now),
            observed: new Set(params.windows ?? windows.map((w) => w.window)),
          };
          this.sessions.set(id, session);
          this.touch(id, session);
          // Only this answer names the new session. Without it the app would stay held.
          deliver();
          return success(projection(id, session, windows));
        });
      },
    },
    "computer.unbind": {
      run: async (input, _binary, deadline, onTimeout) => {
        const id = sessionParams("unbind", input).session;
        this.session(id);
        return this.call(false, deadline, async (helper) => {
          const session = this.session(id);
          await this.releaseSession(helper, id, session, onTimeout, deadline);
          this.closeIfNoLiveSessions();
          return success({ apps: [], released: true });
        });
      },
    },
    "computer.observe": {
      run: async (input, _binary, deadline, onTimeout) => {
        const { session, windows } = selectionParams(input);
        return this.readWindows(session, windows, false, deadline, onTimeout);
      },
    },
    "computer.refresh": {
      run: async (input, binary, deadline, onTimeout) => {
        if (!isRecord(input)) throw new ComputerUseError("invalid_request");
        const { full = false, ...params } = input;
        if (typeof full !== "boolean") throw new ComputerUseError("invalid_request");
        if (!Object.hasOwn(params, "windowId"))
          return this.readWindows(sessionId(params), undefined, full, deadline, onTimeout);
        const { session: id, window, element, screenshot } = sessionParams("get", params);
        this.session(id);
        if (screenshot && !binary) return failure("screenshot_requires_binary");
        return this.call(false, deadline, async (helper) =>
          this.withSession(id, async (session) => {
            const result = await helper.bridge.get(session.binding, {
              window,
              timeoutMs: this.remaining(deadline),
              element,
              screenshot,
              onTimeout,
            });
            this.check(helper);
            return windowResult(id, session, result, full);
          }),
        );
      },
    },
    "computer.act": {
      run: async (input, binary, deadline, onTimeout) => {
        const { session: id, ...action } = sessionParams("act", input);
        this.session(id);
        if (action.screenshot && !binary) return failure("screenshot_requires_binary");
        return this.call(false, deadline, async (helper) =>
          this.withSession(id, async (session) => {
            const remaining = this.remaining(deadline);
            if (remaining <= 500) return failure("request_timeout");
            const result = await helper.bridge.act(
              { ...action, binding: session.binding },
              { onTimeout, timeoutMs: remaining, budgetMs: remaining - 500 },
            );
            this.check(helper);
            return windowResult(id, session, result);
          }),
        );
      },
    },
  } satisfies Record<keyof typeof COMPUTER_USE_USAGE, Operation>;

  async info() {
    const enabled = this.deps.computerUseEnabled !== false;
    const presentPath = enabled ? this.helperPath() : undefined;
    let optedIn = this.isOptedIn();
    if (
      presentPath &&
      optedIn &&
      !this.permissionCache.peek(presentPath, HELPER_PERMISSION_TTL_MS)
    ) {
      const pending = this.refreshPermissions(presentPath);
      if (!this.permissionCache.peek(presentPath)) {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            pending,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, this.deps.coldProbeWaitMs);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        // The person can turn Computer Use off while the probe runs.
        optedIn = this.isOptedIn();
      }
    }
    const installed = Boolean(presentPath);
    const live = this.helper?.access.status === "authorized" && !this.helper.bridge.closed;
    const permitted = presentPath ? this.permissionCache.peek(presentPath)?.result : undefined;
    const state = !installed
      ? "off"
      : !optedIn
        ? "not_set_up"
        : (permitted ?? live)
          ? "on"
          : "needs_permission";
    return {
      capability: {
        id: "computer_use",
        sessionApi: SESSION_API,
        prefix: "computer",
        title: "Window Control",
        state,
        optedIn,
        personal: true,
        actions: enabled ? Object.keys(this.operations) : [],
        ...(installed ? { guide: COMPUTER_USE_GUIDE } : {}),
      },
      actions: installed ? Object.keys(this.operations) : [],
      usage: installed ? { ...COMPUTER_USE_USAGE } : {},
    };
  }

  prepare(
    action: string,
    _peer: string,
    args: unknown,
    body?: Uint8Array,
  ): PreparedOperation | undefined {
    const deadline = this.deps.now() + CALL_TIMEOUT_MS;
    if (!Object.hasOwn(this.operations, action) || !this.helperPath()) return;
    const operation: Operation = this.operations[action as keyof typeof this.operations];
    const connection = this.connection;
    const input = isRecord(args) ? args : {};
    const valid = isRecord(args) || (args === undefined && action === "computer.getApps");
    const previous = this.queue;
    let finish!: () => void;
    const slot = new Promise<void>((resolve) => {
      finish = resolve;
    });
    // Reserve before the audit write. Releasing a refused call still waits for its predecessor.
    this.queue = previous.then(() => slot);
    let auditExpired = false;
    let auditTimer!: NodeJS.Timeout;
    const auditTimeout = new Promise<ActionResponse>((resolve) => {
      auditTimer = setTimeout(
        () => {
          auditExpired = true;
          finish();
          resolve(computerRefusal("request_timeout"));
        },
        Math.ceil(deadline - this.deps.now()),
      ).unref();
    });
    return {
      auditTimeout,
      run: async () => {
        clearTimeout(auditTimer);
        if (body?.byteLength) return failure("invalid_request");
        if (!valid) return failure("invalid_request");
        if (connection !== this.connection) return failure("connection_closed");
        if (auditExpired) return failure("request_timeout");
        try {
          await this.beforeDeadline(deadline, () => previous);
          const result = await this.onHelper(async (onTimeout, deliver) => {
            if (connection !== this.connection) throw new ComputerUseError("connection_closed");
            this.checkExecutionEnabled();
            return operation.run(input, body !== undefined, deadline, onTimeout, deliver);
          }, deadline);
          if (Buffer.byteLength(JSON.stringify(result.response)) > JSON_LIMIT)
            throw new Refused(failure("output_too_large"));
          return result;
        } catch (cause) {
          if (typeof input.session === "string" && errorCode(cause) !== "invalid_request")
            this.sessions.get(input.session)?.trees.clear();
          const stepCount =
            action === "computer.act"
              ? Array.isArray(input.steps)
                ? input.steps.length
                : 1
              : undefined;
          return this.refusal(cause, connection, deadline, stepCount);
        }
      },
      release: () => {
        clearTimeout(auditTimer);
        finish();
      },
    };
  }

  private onHelper<T>(
    run: (onTimeout: (error: ComputerUseError) => void, deliver: () => void) => Promise<T>,
    deadline?: number,
  ): Promise<T> {
    const previous = this.helperQueue;
    const turn = deadline === undefined ? previous : this.beforeDeadline(deadline, () => previous);
    const work = turn.then(async () => {
      // A reply during the grace period leaves the helper usable. A hard deadline loses its sessions.
      let timeout: ComputerUseError | undefined;
      let delivered = false;
      const result = await run(
        (error) => {
          timeout = error;
        },
        () => {
          delivered = true;
        },
      );
      if (timeout && !delivered) throw timeout;
      return result;
    });
    const settled = work.then(
      () => {},
      () => {},
    );
    // A wait can expire before the predecessor finishes. Later work still waits for both.
    this.helperQueue = previous.then(() => settled);
    return work;
  }

  private async beforeDeadline<T>(deadline: number, start: () => Promise<T>): Promise<T> {
    const ms = this.remaining(deadline);
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ComputerUseError("request_timeout")), ms);
    });
    try {
      return await Promise.race([start(), expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  private remaining(deadline: number): number {
    const ms = Math.ceil(deadline - this.deps.now());
    if (ms <= 0) throw new ComputerUseError("request_timeout");
    return ms;
  }

  private async releaseSession(
    helper: Helper,
    id: string,
    session: Session,
    onTimeout: (error: ComputerUseError) => void,
    deadline: number,
  ): Promise<void> {
    try {
      await helper.bridge.unbind(session.binding, {
        onTimeout,
        timeoutMs: this.remaining(deadline),
      });
    } catch (cause) {
      if (!endedBinding.has(errorCode(cause))) throw cause;
    }
    this.check(helper);
    this.forget(id, session);
  }

  private pendingReleaseForBind(): Promise<void> | undefined {
    if (this.sessions.size < MAX_SESSIONS) return;
    const releases = [...this.sessions.values()].flatMap((session) => session.idleRelease ?? []);
    if (releases.length) return Promise.any(releases);
  }

  /** The connection to Rome ended: its sessions end with the helper. */
  disconnect(): void {
    this.connection += 1;
    this.queue = Promise.resolve();
    this.helperQueue = Promise.resolve();
    this.refreshing = undefined;
    this.closeHelper();
  }

  private async refusal(
    cause: unknown,
    connection: number,
    deadline: number,
    stepCount?: number,
  ): Promise<BinaryActionResult> {
    if (cause instanceof Refused) return cause.result;
    const code = errorCode(cause);
    const progress =
      cause instanceof ComputerUseError && cause.completedSteps !== undefined
        ? {
            completedSteps: cause.completedSteps,
            ...(cause.completedSteps === stepCount
              ? { failedPhase: "refresh" }
              : { failedStep: cause.completedSteps }),
          }
        : undefined;
    if (code === "device_sessions_full")
      return failure(code, { hasOpenSessions: this.sessions.size > 0 });
    if (
      (code === "window_occluded" || code === "screen_covered") &&
      cause instanceof ComputerUseError &&
      cause.occluder
    ) {
      return failure(code, { occluder: cause.occluder, ...progress });
    }
    const helper = this.helper;
    if (
      helper &&
      connection === this.connection &&
      (code === "needs_system_permission" ||
        code === "accessibility_permission_required" ||
        code === "screen_recording_permission_required")
    ) {
      this.permissionCache.invalidate(helper.appPath);
      const access = await this.beforeDeadline(deadline, () => helper.bridge.recheckAccess()).catch(
        () => undefined,
      );
      if (this.helper === helper && access) {
        this.updateAccess(helper, access);
        if (access.status === "needs_system_permission")
          return failure(code, { missing: access.missing, ...progress });
      }
    }
    return code === "capture_limit"
      ? failure("output_too_large", { ...progress, code })
      : failure(code, progress);
  }

  private async call(
    start: boolean,
    deadline: number,
    run: (helper: Helper) => Promise<BinaryActionResult>,
  ): Promise<BinaryActionResult> {
    const connection = this.connection;
    let helper: Helper | undefined;
    try {
      helper = await this.beforeDeadline(deadline, () => this.ready(start, connection, deadline));
      this.check(helper);
      this.checkExecutionEnabled();
      clearTimeout(helper.timer);
      return await run(helper);
    } catch (cause) {
      if (helper?.interruption) throw new Refused(failure(helper.interruption, undefined, true));
      throw cause;
    } finally {
      if (connection === this.connection) this.idleHelper();
    }
  }

  /** The running helper, ready for a window call, or a refusal saying why it is not. */
  private async ready(start: boolean, connection: number, deadline: number): Promise<Helper> {
    if (this.helper?.bridge.closed) this.closeHelper();
    if (!this.helper) {
      if (!start) throw new ComputerUseError("session_expired");
      // The person sets Computer Use up in the app. A call never starts it.
      if (!this.isOptedIn()) throw new Refused(failure("needs_system_permission"));
      await this.launch(connection, deadline);
    }
    let helper = this.helper;
    if (!helper || connection !== this.connection) throw new ComputerUseError("connection_closed");
    if (helper.access.status !== "authorized") {
      this.remaining(deadline);
      this.checkExecutionEnabled();
      const access = await helper.bridge.recheckAccess().catch(() => undefined);
      this.remaining(deadline);
      if (
        helper.bridge.closed &&
        !helper.interruption &&
        start &&
        connection === this.connection &&
        !this.sessions.size
      ) {
        // The helper ended to see a grant only a new process sees. A new one starts with it.
        this.closeHelper();
        helper = await this.launch(connection, deadline);
      } else {
        if (helper.interruption) throw new Refused(failure(helper.interruption, undefined, true));
        this.check(helper);
        if (access) this.updateAccess(helper, access);
      }
    }
    if (helper.access.status !== "authorized") {
      throw new Refused(failure("needs_system_permission", { missing: helper.access.missing }));
    }
    return helper;
  }

  /**
   * Starts the helper. A Rome connection that ended during the wait closes only this late
   * helper and publishes nothing.
   */
  private async launch(connection: number, deadline: number): Promise<Helper> {
    const appPath = this.helperPath();
    if (!appPath) throw new ComputerUseError("computer_use_helper_missing");
    this.checkExecutionEnabled();
    this.permissionCache.invalidate(appPath);
    const bridge = await this.deps.launch({
      helperPath: appPath,
      startupTimeoutMs: Math.min(STARTUP_TIMEOUT_MS, this.remaining(deadline)),
      locale: this.deps.computerUseLocale?.(),
      includeAccess: true,
    });
    // Readiness can expire while the helper starts. Only the call that started it owns this bridge.
    if (this.deps.now() >= deadline) {
      bridge.close();
      throw new ComputerUseError("request_timeout");
    }
    const access = bridge.initialAccess;
    if (connection !== this.connection || !access) {
      bridge.close();
      throw new ComputerUseError(access ? "connection_closed" : "method_unavailable");
    }
    const helper: Helper = { bridge, appPath, access };
    if (bridge.closed) throw new ComputerUseError("connection_closed");
    this.helper = helper;
    bridge.onDisconnect((error) => {
      if (this.helper !== helper) return;
      // The helper exited, stopped locally or missed a hard deadline: its sessions end with
      // this connection.
      if (interruptions.has(error.code)) helper.interruption = error.code as Interruption;
      this.closeHelper();
    });
    void this.watchAccess(helper);
    return helper;
  }

  private check(helper: Helper): void {
    if (this.helper !== helper || helper.bridge.closed)
      throw new ComputerUseError("session_expired");
  }

  private session(id: string): Session {
    const session = this.sessions.get(id);
    if (!session || session.expired) throw new ComputerUseError("session_expired");
    return session;
  }

  /** Runs a call on an open session. Only loss of its binding ends the session. */
  private async withSession<T>(id: string, run: (session: Session) => Promise<T>): Promise<T> {
    const session = this.session(id);
    clearTimeout(session.timer);
    session.deadline = undefined;
    try {
      return await run(session);
    } catch (cause) {
      if (!endedBinding.has(errorCode(cause))) throw cause;
      if (this.sessions.get(id) !== session) throw cause;
      this.forget(id, session);
      this.closeIfNoLiveSessions();
      throw new ComputerUseError("session_expired", {
        cause,
        completedSteps: cause instanceof ComputerUseError ? cause.completedSteps : undefined,
      });
    } finally {
      if (this.sessions.get(id) === session) this.touch(id, session);
    }
  }

  /** Follows the helper's permission state for as long as it runs. */
  private async watchAccess(helper: Helper): Promise<void> {
    while (this.helper === helper && !helper.bridge.closed) {
      try {
        const next = await helper.bridge.accessStatus(helper.access.revision, {
          timeoutMs: this.deps.idleMs + 15_000,
        });
        this.updateAccess(helper, next);
      } catch (cause) {
        if (errorCode(cause) !== "request_timeout") return;
      }
    }
  }

  private updateAccess(helper: Helper, access: HelperAccess): void {
    if (this.helper !== helper || access.revision <= helper.access.revision) return;
    // Any revision advance from an authorized state means a permission went away in between
    // and the helper already cleared its bindings.
    if (
      (access.status !== "authorized" || helper.access.status === "authorized") &&
      this.sessions.size > 0
    ) {
      for (const [id, session] of this.sessions) this.forget(id, session);
      this.idleHelper();
    }
    helper.access = access;
    this.permissionCache.invalidate(helper.appPath);
  }

  /** Restarts a session's idle clock. */
  private touch(id: string, session: Session): void {
    clearTimeout(session.timer);
    session.deadline = this.deps.now() + this.deps.idleMs;
    const expire = () => {
      // A window call ahead of this timer can renew the session.
      void this.onHelper(async () => {
        if (
          this.sessions.get(id) !== session ||
          session.deadline === undefined ||
          session.idleRelease
        )
          return;
        const remaining = session.deadline - this.deps.now();
        if (remaining > 0) {
          clearTimeout(session.timer);
          session.timer = setTimeout(expire, Math.ceil(remaining)).unref();
          return;
        }
        const helper = this.helper;
        if (!helper) return;
        const firstAttempt = !session.expired;
        session.expired = true;
        if (this.closeIfNoLiveSessions()) return;
        // Send in FIFO order. Only a bind that needs a slot waits for the reply.
        const deadline = this.deps.now() + MAX_WINDOW_BUDGET_MS;
        session.idleRelease = this.releaseSession(helper, id, session, () => {}, deadline);
        void session.idleRelease.catch(() => {
          if (this.sessions.get(id) !== session) return;
          session.idleRelease = undefined;
          if (firstAttempt) expire();
          else session.timer = setTimeout(expire, this.deps.idleMs).unref();
        });
      });
    };
    session.timer = setTimeout(expire, this.deps.idleMs).unref();
  }

  private forget(id: string, session: Session): void {
    clearTimeout(session.timer);
    if (this.sessions.get(id) === session) {
      this.sessions.delete(id);
    }
  }

  private closeIfNoLiveSessions(): boolean {
    for (const session of this.sessions.values()) if (!session.expired) return false;
    this.closeHelper();
    return true;
  }

  /** With no session open, the helper exits once it has gone a full idle period without a call. */
  private idleHelper(): void {
    const helper = this.helper;
    if (!helper) return;
    clearTimeout(helper.timer);
    helper.timer = undefined;
    if (this.sessions.size > 0) return;
    const timer = setTimeout(() => {
      void this.onHelper(async () => {
        if (this.helper === helper && helper.timer === timer && this.sessions.size === 0)
          this.closeHelper();
      });
    }, this.deps.idleMs).unref();
    helper.timer = timer;
  }

  /**
   * Ends the sessions by closing the helper. The last permission check stays, so status reads
   * need no new probe.
   */
  private closeHelper(): void {
    for (const [id, session] of this.sessions) this.forget(id, session);
    const helper = this.helper;
    this.helper = undefined;
    if (!helper) return;
    clearTimeout(helper.timer);
    helper.bridge.close();
  }

  private refreshPermissions(path: string) {
    if (this.refreshing) return this.refreshing;
    // A disconnect detaches the refresh, so it schedules nothing after it.
    const pending = Promise.resolve()
      .then(async () => {
        if (this.refreshing !== pending || !this.isOptedIn()) return;
        await this.permissionCache.check(path);
      })
      .catch(() => {})
      .finally(() => {
        if (this.refreshing === pending) this.refreshing = undefined;
      });
    this.refreshing = pending;
    return pending;
  }
}

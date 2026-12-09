import { randomBytes } from "node:crypto";
import { isRecord, type ActionResponse, type BinaryActionResult } from "../actions.js";
import { ComputerUseBridge } from "./bridge.js";
import { discoverHelper, findInstalledHelper } from "./discovery.js";
import {
  createHelperPermissionCache,
  helperInterruption,
  HELPER_PERMISSION_TTL_MS,
  type HelperPermissionCache,
  probeHelperPermissions,
  verifyProbeBundle,
} from "./launch.js";
import {
  isComputerUseOptedIn,
  migrateComputerUseOptIn,
  setComputerUseOptIn,
  type ComputerUseOptInSource,
} from "./opt-in.js";
import {
  ComputerUseError,
  JSON_LIMIT,
  MAX_WINDOW_BUDGET_MS,
  PNG_LIMIT,
  requestParams,
  sessionParams,
  type HelperAccess,
  type Results,
} from "./protocol.js";
import { computerRefusal } from "./refusal.js";

// Design: docs/design/computer-use.md. Rome calls these actions with
// `rome-node device run <device> computer.<operation>`. Nobody approves a call:
// the macOS permissions are the opt-in, and the device switch turns every remote
// action off. The person stops an agent by stopping its conversation.

/** A session with no call for this long ends. A host with no session leaves the shared helper after it too. */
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

function windowResult(
  session: string,
  { binding: _, screenshot, ...result }: Awaited<ReturnType<Bridge["observe" | "act"]>>,
): BinaryActionResult {
  if (!screenshot) return success({ session, ...result });
  const { png, ...descriptor } = screenshot;
  if (png.byteLength > PNG_LIMIT) return failure("output_too_large");
  return success({ session, ...result, screenshot: descriptor }, png);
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

/** Helper codes that mean the helper no longer holds the session's window. */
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
  | "openPermissionGuide"
  | "closed"
  | "windows"
  | "bind"
  | "unbind"
  | "observe"
  | "act"
  | "close"
  | "onDisconnect"
>;

export type EnsureComputerUseHelper = (options?: { force?: boolean }) => Promise<boolean>;

export interface HelperOptions {
  executionEnabled?: () => boolean;
  computerUseLocale?: () => string | undefined;
  ensureHelper?: EnsureComputerUseHelper;
  helperAvailable?: () => boolean;
  strictBundledAppPath?: boolean;
  permissionCache?: HelperPermissionCache;
  isOptedIn?: () => boolean;
  setOptedIn?: (optedIn: boolean, source: ComputerUseOptInSource) => void;
  hasExistingGrant?: () => boolean;
}

interface HostDeps extends HelperOptions {
  bundledAppPath?: string;
  discover: typeof discoverHelper;
  findInstalled: typeof findInstalledHelper;
  probePermissions: typeof probeHelperPermissions;
  coldProbeWaitMs: number;
  launch: (options: Parameters<typeof ComputerUseBridge.launch>[0]) => Promise<Bridge>;
  idleMs: number;
  now: () => number;
}

/**
 * This host's connection to the Mac user's one helper. It stays open while a session is open,
 * or briefly before the first bind. The helper exits once no host stays connected.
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

/** One bound window. */
interface Session {
  deadline?: number;
  expired?: boolean;
  idleRelease?: Promise<void>;
  binding: string;
  window: Results["bind"]["window"];
  timer?: NodeJS.Timeout;
}

interface Operation {
  usage: string;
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
  private readonly windowSessions = new Map<number, string>();
  private readonly sessions = new Map<string, Session>();
  /** Window calls run one at a time, in arrival order, whichever Rome instance sends them. */
  private queue: Promise<void> = Promise.resolve();
  /** Native cleanup can run while an incoming call waits for its audit write. */
  private helperQueue: Promise<void> = Promise.resolve();
  /** Counts ended connections. Work that began on an earlier one stops at its next wait. */
  private connection = 0;
  private readonly deps: HostDeps;
  private readonly permissionCache: HelperPermissionCache;
  private discovering?: Promise<string>;
  private ensuring?: Promise<void>;
  private refreshing?: Promise<void>;
  private discoveryRetryAt = -Infinity;

  constructor(deps: Partial<HostDeps> = {}) {
    this.deps = {
      discover: discoverHelper,
      findInstalled: findInstalledHelper,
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
    if (process.platform === "darwin" && deps.hasExistingGrant) {
      try {
        migrateComputerUseOptIn(deps.hasExistingGrant);
      } catch {
        // An unwritable preference leaves background probes disabled.
      }
    }
  }

  private checkExecutionEnabled(): void {
    if (this.deps.executionEnabled?.() === false) throw new Refused(failure("computer_use_off"));
  }

  private isOptedIn() {
    return (this.deps.isOptedIn ?? isComputerUseOptedIn)();
  }

  private recordOptIn() {
    try {
      if (this.deps.setOptedIn) this.deps.setOptedIn(true, "request_access");
      else setComputerUseOptIn(true, { source: "request_access" });
    } catch {
      // A session can run without the opt-in file. Only background probes need it.
    }
  }

  private readonly operations = {
    "computer.windows": {
      usage: "{application?}. List windows, optionally filtered by application.",
      run: async (input, _binary, deadline, onTimeout) => {
        const args = requestParams("windows", input);
        return this.call(true, deadline, async (helper) => {
          const { windows } = await helper.bridge.windows(args?.application, {
            onTimeout,
            timeoutMs: this.remaining(deadline),
          });
          this.check(helper);
          return success({
            windows: windows.map(({ binding: _, ownership: __, ...window }) => window),
          });
        });
      },
    },
    "computer.bind": {
      usage:
        "{window}. Open a session on a window by its numeric ID. Binding a bound window again returns its session.",
      run: async (input, _binary, deadline, onTimeout, deliver) => {
        const { window } = requestParams("bind", input);
        // A failed unbind leaves the slot occupied. Recheck it before sending the bind.
        const release = this.pendingReleaseForBind(window)?.catch(() => {});
        if (release) {
          const connection = this.connection;
          await this.beforeDeadline(deadline, () => release);
          if (connection !== this.connection) throw new ComputerUseError("connection_closed");
        }
        return this.call(true, deadline, async (helper) => {
          const previousId = this.windowSessions.get(window);
          const previous = previousId ? this.sessions.get(previousId) : undefined;
          if (!previous && this.sessions.size >= MAX_SESSIONS)
            throw new ComputerUseError("too_many_sessions");
          const revision = helper.access.revision;
          // The helper revalidates the process and AX root even when the window number is known.
          const bound = await helper.bridge
            .bind(window, { onTimeout, timeoutMs: this.remaining(deadline) })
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
                : failure("needs_system_permission", {
                    missing: access.missing,
                    guideOpened: access.guideOpened,
                  }),
            );
          }
          if (previous && previousId) {
            if (previous.binding === bound.binding) {
              if (!previous.expired) {
                this.touch(previousId, previous);
                return success({ session: previousId, window: bound.window });
              }
            }
            this.forget(previousId, previous);
          }
          const id = "s" + randomBytes(12).toString("base64url");
          const session: Session = { binding: bound.binding, window: bound.window };
          this.sessions.set(id, session);
          this.windowSessions.set(window, id);
          this.touch(id, session);
          // Only this answer names the new session. Without it the window would stay held.
          deliver();
          return success({ session: id, window: bound.window });
        });
      },
    },
    "computer.unbind": {
      usage: "{session}. Close the session when you are done with its window.",
      run: async (input, _binary, deadline, onTimeout) => {
        const { binding: id } = sessionParams("unbind", input);
        this.session(id);
        return this.call(false, deadline, async (helper) => {
          const session = this.session(id);
          await this.releaseSession(helper, id, session, onTimeout, deadline);
          this.closeIfNoLiveSessions();
          return success({ session: id, released: true });
        });
      },
    },
    "computer.observe": {
      usage:
        "{session, element?, screenshot?}. Read the Accessibility tree, optionally rooted at an element ref. " +
        "Act on the refs of the latest observe. " +
        "screenshot: true requires binary output (rome-node device run --output FILE) and returns the PNG, at most 1568 pixels on its longest edge.",
      run: async (input, binary, deadline, onTimeout) => {
        const { binding: id, element, screenshot } = sessionParams("observe", input);
        this.session(id);
        if (screenshot && !binary) return failure("screenshot_requires_binary");
        return this.call(false, deadline, async (helper) =>
          this.withSession(id, async (session) => {
            const result = await helper.bridge.observe(session.binding, {
              timeoutMs: this.remaining(deadline),
              element,
              screenshot,
              onTimeout,
            });
            this.check(helper);
            return windowResult(id, result);
          }),
        );
      },
    },
    "computer.act": {
      usage:
        "{session, steps, observe?}. Run 1–32 steps in order. Each step has a type: click {element} or {x,y}, " +
        "set_value {element,value}, perform {element,action}, type_text {text}, key_press {key} (e.g. cmd+s), " +
        "scroll {direction,pages,element} or {direction,pages,x,y}, drag {x,y,toX,toY}. " +
        "Set observe to true or {element?,screenshot?} to read the settled window. Screenshots require --output FILE. " +
        "When the window is occluded or an action outcome is unknown, observe before deciding what to do next.",
      run: async (input, binary, deadline, onTimeout) => {
        const { binding: id, ...action } = sessionParams("act", input);
        this.session(id);
        if (typeof action.observe === "object" && action.observe.screenshot && !binary)
          return failure("screenshot_requires_binary");
        return this.call(false, deadline, async (helper) =>
          this.withSession(id, async (session) => {
            const remaining = this.remaining(deadline);
            if (remaining <= 500) return failure("request_timeout");
            const result = await helper.bridge.act(
              { ...action, binding: session.binding },
              { onTimeout, timeoutMs: remaining, budgetMs: remaining - 500 },
            );
            this.check(helper);
            return windowResult(id, result);
          }),
        );
      },
    },
  } satisfies Record<string, Operation>;

  async info() {
    let optedIn = this.isOptedIn();
    let presentPath = this.installedHelperPath();
    if (
      optedIn &&
      !(presentPath && this.permissionCache.peek(presentPath, HELPER_PERMISSION_TTL_MS))
    ) {
      const pending = this.refreshPermissions(presentPath);
      if (pending && presentPath && !this.permissionCache.peek(presentPath)) {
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
        optedIn = this.isOptedIn();
        presentPath = this.installedHelperPath();
      }
    }
    const live = this.helper?.access.status === "authorized" && !this.helper.bridge.closed;
    const installed =
      Boolean(presentPath || this.deps.helperAvailable?.()) || (!this.deps.ensureHelper && live);
    const permitted = presentPath ? this.permissionCache.peek(presentPath)?.result : undefined;
    const state = !installed
      ? "off"
      : !optedIn
        ? "not_set_up"
        : (permitted ?? live)
          ? "on"
          : "needs_permission";
    const operations = installed ? Object.entries<Operation>(this.operations) : [];
    return {
      capability: {
        id: "computer_use",
        sessionApi: 5,
        prefix: "computer",
        title: "Window Control",
        state,
        optedIn,
        personal: true,
        actions: Object.keys(this.operations),
      },
      actions: operations.map(([action]) => action),
      usage: Object.fromEntries(operations.map(([action, { usage }]) => [action, usage])),
    };
  }

  prepare(
    action: string,
    _peer: string,
    args: unknown,
    body?: Uint8Array,
  ): PreparedOperation | undefined {
    const deadline = this.deps.now() + CALL_TIMEOUT_MS;
    if (!Object.hasOwn(this.operations, action)) return;
    const operation: Operation = this.operations[action as keyof typeof this.operations];
    const connection = this.connection;
    const input = isRecord(args) ? args : {};
    const valid = isRecord(args) || (args === undefined && action === "computer.windows");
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
            return failure("output_too_large");
          return result;
        } catch (cause) {
          const stepCount =
            action === "computer.act" && Array.isArray(input.steps)
              ? input.steps.length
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

  private pendingReleaseForBind(window: number): Promise<void> | undefined {
    const id = this.windowSessions.get(window);
    if (id) return this.sessions.get(id)?.idleRelease;
    if (this.sessions.size < MAX_SESSIONS) return;
    const releases = [...this.sessions.values()].flatMap((session) => session.idleRelease ?? []);
    if (releases.length) return Promise.any(releases);
  }

  /** The connection to Rome ended: this host's sessions end. Other hosts keep theirs. */
  disconnect(): void {
    this.connection += 1;
    this.queue = Promise.resolve();
    this.helperQueue = Promise.resolve();
    this.discovering = undefined;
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
              ? { failedPhase: "observe" }
              : { failedStep: cause.completedSteps }),
          }
        : undefined;
    if (code === "device_sessions_full")
      return failure(code, { hasOpenSessions: this.sessions.size > 0 });
    if (code === "window_occluded" && cause instanceof ComputerUseError && cause.occluder) {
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
      const access = await this.beforeDeadline(deadline, () =>
        helper.bridge.openPermissionGuide(),
      ).catch(() => undefined);
      if (this.helper === helper && access) {
        this.updateAccess(helper, access);
        if (access.status === "needs_system_permission")
          return failure(code, {
            missing: access.missing,
            guideOpened: access.guideOpened,
            ...progress,
          });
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
      await this.launch(connection, deadline);
    }
    const helper = this.helper;
    if (!helper || connection !== this.connection) throw new ComputerUseError("connection_closed");
    if (helper.access.status !== "authorized") {
      this.remaining(deadline);
      this.checkExecutionEnabled();
      // Bring the guide back when a window operation needs the missing grant.
      const access = await helper.bridge.openPermissionGuide().catch(() => undefined);
      this.remaining(deadline);
      this.check(helper);
      if (access) this.updateAccess(helper, access);
    }
    if (helper.access.status !== "authorized") {
      const { missing, guideOpened } = helper.access;
      throw new Refused(failure("needs_system_permission", { missing, guideOpened }));
    }
    return helper;
  }

  /**
   * Joins the shared helper, starting it when none runs. A Rome connection that ended during a
   * wait closes only this late helper connection and publishes nothing.
   */
  private async launch(connection: number, deadline: number): Promise<Helper> {
    const appPath = await this.findHelper();
    if (connection !== this.connection) throw new ComputerUseError("connection_closed");
    this.checkExecutionEnabled();
    this.permissionCache.invalidate(appPath);
    const bridge = await this.deps.launch({
      appPath,
      startupTimeoutMs: Math.min(STARTUP_TIMEOUT_MS, this.remaining(deadline)),
      locale: this.deps.computerUseLocale?.(),
      includeAccess: true,
    });
    // Readiness can expire while the launcher connects. Only the call that joined owns this bridge.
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
    this.recordOptIn();
    bridge.onDisconnect((error) => {
      if (this.helper !== helper) return;
      // The helper exited, stopped locally or missed a hard deadline: its sessions end with
      // this connection. A capture end is a reply to the running call and leaves it open.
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

  /** Runs a call on an open session. A helper that lost the window ends the session. */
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
    // The helper revokes its bindings when a permission goes away.
    if (access.status !== "authorized" && this.sessions.size > 0) {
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
        // Send in FIFO order. Only a bind that needs this window or its slot waits for the reply.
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
      this.windowSessions.delete(session.window.window);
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
   * Ends this host's sessions by leaving the shared helper. The last permission check stays, so
   * status reads need no new probe.
   */
  private closeHelper(): void {
    for (const [id, session] of this.sessions) this.forget(id, session);
    const helper = this.helper;
    this.helper = undefined;
    if (!helper) return;
    clearTimeout(helper.timer);
    helper.bridge.close();
  }

  private installedHelperPath(): string | undefined {
    const { bundledAppPath, strictBundledAppPath, findInstalled } = this.deps;
    try {
      return findInstalled({ bundledAppPath, strictBundledAppPath });
    } catch {
      return undefined;
    }
  }

  private refreshPermissions(presentPath: string | undefined) {
    if (this.refreshing) return this.refreshing;
    if (this.deps.now() < this.discoveryRetryAt) return;
    // A disconnect detaches the refresh before discovery can schedule another probe.
    const pending = Promise.resolve()
      .then(async () => {
        if (this.refreshing !== pending || !this.isOptedIn()) return;
        const path = await this.findHelper(true);
        if (this.refreshing !== pending || !this.isOptedIn()) return;
        await this.permissionCache.check(path);
      })
      .catch((cause) => {
        if (this.refreshing !== pending) return;
        this.discoveryRetryAt = this.deps.now() + HELPER_PERMISSION_TTL_MS;
        if (presentPath && !helperInterruption(cause)) this.permissionCache.invalidate(presentPath);
      })
      .finally(() => {
        if (this.refreshing === pending) this.refreshing = undefined;
      });
    this.refreshing = pending;
    return pending;
  }

  private findHelper(forProbe = false): Promise<string> {
    if (this.discovering) return this.discovering;
    const pending = this.resolveHelper(forProbe)
      .then((path) => {
        if (this.discovering === pending) this.discoveryRetryAt = -Infinity;
        return path;
      })
      .finally(() => {
        if (this.discovering === pending) this.discovering = undefined;
      });
    this.discovering = pending;
    return pending;
  }

  private ensureReady(ensureHelper: EnsureComputerUseHelper, force = false) {
    if (this.ensuring && !force) return this.ensuring;
    // A forced repair runs after any pending check and also serves later callers.
    const previous = this.ensuring?.catch(() => {}) ?? Promise.resolve();
    const pending = previous
      .then(() => (force ? ensureHelper({ force: true }) : ensureHelper()))
      .catch((cause) => {
        const interruption = helperInterruption(cause);
        if (interruption) throw new ComputerUseError(interruption, { cause });
        return false;
      })
      .then((ready) => {
        if (!ready) {
          this.permissionCache.invalidate();
          throw new ComputerUseError("computer_use_helper_missing");
        }
      })
      .finally(() => {
        if (this.ensuring === pending) this.ensuring = undefined;
      });
    this.ensuring = pending;
    return pending;
  }

  private async resolveHelper(forProbe: boolean): Promise<string> {
    const { discover, bundledAppPath, strictBundledAppPath, ensureHelper } = this.deps;
    const options = {
      bundledAppPath,
      strictBundledAppPath,
      ...(forProbe && discover === discoverHelper && { verifyBundle: verifyProbeBundle }),
    };
    if (ensureHelper) await this.ensureReady(ensureHelper);
    try {
      return await discover(options);
    } catch (cause) {
      const interruption = helperInterruption(cause);
      if (interruption) throw new ComputerUseError(interruption, { cause });
      const code = errorCode(cause);
      if (
        !ensureHelper ||
        (code !== "computer_use_helper_missing" && !(forProbe && code === "invalid_helper_bundle"))
      )
        throw cause;
      this.permissionCache.invalidate();
      await this.ensureReady(ensureHelper, true);
      return discover(options);
    }
  }
}

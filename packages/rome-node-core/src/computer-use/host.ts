import { randomBytes } from "node:crypto";
import { actionError, isRecord, type ActionResponse, type BinaryActionResult } from "../actions.js";
import { isUuid } from "../frame.js";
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
  PNG_LIMIT,
  requestParams,
  sessionParams,
  type HelperAccess,
  type Results,
} from "./protocol.js";

// Design: docs/design/computer-use.md. Rome calls these actions with
// `rome-node device run <device> computer.<operation>`. Nobody approves a call:
// the macOS permissions are the opt-in, and the device switch turns every remote
// action off. The person stops an agent by stopping its conversation.

/** A session with no call for this long ends. A helper with no session exits after it too. */
const IDLE_MS = 3 * 60_000;
const MAX_SESSIONS = 8;
const COLD_PROBE_WAIT_MS = 1500;
const STARTUP_TIMEOUT_MS = 8000;
const empty = new Uint8Array();
const permissionAlertBundleId = "com.apple.accessibility.universalAccessAuthWarn";

function success(result: unknown, body: Uint8Array = empty): BinaryActionResult {
  return { response: { type: "response", ok: true, result }, body };
}

function failure(code: string, detail = code, details?: Record<string, unknown>) {
  return { response: actionError(code, detail, details), body: empty };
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

const windowOccludedRecovery =
  "Once the blocker is gone, observe the target and determine what the action already did. " +
  "Do only the remaining work. If you cannot tell what already happened, ask the user.";

const errorMessages: Partial<Record<ComputerUseError["code"], string>> = {
  computer_use_unsupported_platform: "The Computer Use Helper requires macOS.",
  computer_use_helper_missing: "The Computer Use Helper is missing from this Mac.",
  unsupported_version: "Update the Mac helper and the device host to use window sessions.",
  window_in_use:
    "Another chat holds this window. Choose a free window or wait for its session to end.",
  session_expired: "This session ended. Bind the window again with computer.bind.",
  too_many_sessions: `${MAX_SESSIONS} windows are bound on this Mac. Unbind one you no longer use.`,
  action_outcome_unknown:
    "The Mac did not confirm the outcome. Observe again before deciding what to do next.",
  window_occluded: windowOccludedRecovery,
  window_focus_unavailable:
    "Keyboard input requires the bound window to have focus within its app. Focus that window before sending keys, or use an element action such as click or set_value.",
};

/** Helper codes that mean the helper no longer holds the session's window. */
const endedBinding = new Set<unknown>(["binding_not_found", "binding_unavailable"]);

type Bridge = Pick<
  ComputerUseBridge,
  | "initialAccess"
  | "accessStatus"
  | "openPermissionGuide"
  | "instanceId"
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
  blockedPages?: () => Promise<string[]>;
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

/** The running helper. It lives while a session is open, or briefly before the first bind. */
interface Helper {
  idleSince?: number;
  bridge: Bridge;
  appPath: string;
  access: HelperAccess;
  /** Set while no session is open: the helper exits when it fires. */
  timer?: NodeJS.Timeout;
}

/** One bound window. */
interface Session {
  owner: string;
  deadline?: number;
  expired?: boolean;
  binding: string;
  window: Results["bind"]["window"];
  timer?: NodeJS.Timeout;
}

interface Operation {
  usage: string;
  run: (
    args: unknown,
    binary: boolean,
    owner: string,
    deadline: number,
    onTimeout: (error: ComputerUseError) => void,
  ) => Promise<BinaryActionResult>;
}

interface PreparedOperation {
  run(refusal?: ActionResponse): Promise<BinaryActionResult>;
  release(): void;
}

export class ComputerUseHost {
  private helper?: Helper;
  private interrupted?: "capture_ended" | "request_timeout";
  private readonly waiting = new Set<{ owner: string; cancel(): void }>();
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
      run: async (input, _binary, owner, _deadline, onTimeout) => {
        const args = requestParams("windows", input);
        return this.call(true, async (helper) => {
          const { windows } = await helper.bridge.windows(args?.application, { owner, onTimeout });
          this.check(helper);
          return success({
            windows: windows.map(({ binding, ownership, ...window }) => {
              const id = this.windowSessions.get(window.window);
              const held = id ? this.sessions.get(id) : undefined;
              if (ownership === "mine" && held?.binding === binding && held?.owner === owner)
                return { ...window, ownership, session: id };
              return {
                ...window,
                ownership: ownership === "mine" ? "other" : (ownership ?? "free"),
              };
            }),
          });
        });
      },
    },
    "computer.bind": {
      usage:
        "{window}. Open a session on a window by its numeric ID. Binding a bound window again returns its session.",
      run: async (input, _binary, owner, _deadline, onTimeout) => {
        const { window } = requestParams("bind", input);
        return this.call(true, async (helper) => {
          const previousId = this.windowSessions.get(window);
          const previous = previousId ? this.sessions.get(previousId) : undefined;
          if (!previous && this.sessions.size >= MAX_SESSIONS)
            throw new ComputerUseError("too_many_sessions");
          // The helper revalidates the process and AX root even when the window number is known.
          const bound = await helper.bridge.bind(window, { owner, onTimeout });
          this.check(helper);
          if (previous && previousId) {
            if (previous.binding === bound.binding) {
              if (previous.owner !== owner) throw new ComputerUseError("window_in_use");
              if (!previous.expired) {
                this.touch(previousId, previous);
                return success({ session: previousId, window: bound.window });
              }
            }
            this.forget(previousId, previous);
          }
          const id = "s" + randomBytes(12).toString("base64url");
          const session: Session = { owner, binding: bound.binding, window: bound.window };
          this.sessions.set(id, session);
          this.windowSessions.set(window, id);
          this.touch(id, session);
          return success({ session: id, window: bound.window });
        });
      },
    },
    "computer.unbind": {
      usage: "{session}. Close the session when you are done with its window.",
      run: async (input, _binary, owner, _deadline, onTimeout) => {
        const { binding: id } = sessionParams("unbind", input);
        return this.call(false, async (helper) => {
          const session = this.session(id, owner);
          await this.releaseSession(helper, id, session, onTimeout);
          return success({ session: id, released: true });
        });
      },
    },
    "computer.observe": {
      usage:
        "{session, element?, screenshot?}. Read the Accessibility tree, optionally rooted at an element ref. " +
        "Act on the refs of the latest observe. " +
        "screenshot: true requires binary output (rome-node device run --output FILE) and returns the PNG, at most 1568 pixels on its longest edge.",
      run: async (input, binary, owner, _deadline, onTimeout) => {
        const { binding: id, element, screenshot } = sessionParams("observe", input);
        if (screenshot && !binary)
          return failure(
            "screenshot_requires_binary",
            "Use binary output for screenshots: add --output FILE to rome-node device run.",
          );
        return this.call(false, async (helper) =>
          this.withSession(id, owner, async (session) => {
            const {
              screenshot: capture,
              binding: _,
              ...observation
            } = await helper.bridge.observe(session.binding, {
              element,
              screenshot,
              owner,
              onTimeout,
            });
            this.check(helper);
            if (!capture) return success({ session: id, ...observation });
            const { png, ...descriptor } = capture;
            if (png.byteLength > PNG_LIMIT) return failure("output_too_large");
            return success({ session: id, ...observation, screenshot: descriptor }, png);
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
      run: async (input, binary, owner, deadline, onTimeout) => {
        const { binding: id, ...action } = sessionParams("act", input);
        if (typeof action.observe === "object" && action.observe.screenshot && !binary)
          return failure("screenshot_requires_binary", "Save the screenshot with --output FILE.");
        return this.call(false, async (helper) =>
          this.withSession(id, owner, async (session) => {
            const remaining = Math.floor(deadline - this.deps.now());
            if (remaining <= 500)
              return failure("request_timeout", "The batch expired before the first step.");
            const {
              binding: _,
              screenshot,
              ...result
            } = await helper.bridge.act(
              { ...action, binding: session.binding },
              { owner, onTimeout, timeoutMs: remaining, budgetMs: remaining - 500 },
            );
            this.check(helper);
            if (!screenshot) return success({ session: id, ...result });
            const { png, ...descriptor } = screenshot;
            if (png.byteLength > PNG_LIMIT) return failure("output_too_large");
            return success({ session: id, ...result, screenshot: descriptor }, png);
          }),
        );
      },
    },
  } satisfies Record<string, Operation>;

  async info(_peer: string) {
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
    peer: string,
    args: unknown,
    body?: Uint8Array,
  ): PreparedOperation | undefined {
    const deadline = this.deps.now() + 45_000;
    const endChat = action === "computer.end_chat";
    if (!endChat && !Object.hasOwn(this.operations, action)) return;
    const operation: Operation = this.operations[action as keyof typeof this.operations];
    const connection = this.connection;
    const { chat, ...input } = isRecord(args) ? args : {};
    const validChat =
      typeof chat === "string" && chat.length > 0 && Buffer.byteLength(chat) <= 1024;
    const valid =
      (isRecord(args) || (args === undefined && action === "computer.windows")) &&
      (endChat ? validChat && !Object.keys(input).length : chat === undefined || validChat);
    const owner = JSON.stringify([
      isUuid(peer) ? peer.toLowerCase() : peer,
      validChat ? chat : null,
    ]);
    const previous = this.queue;
    let finish!: () => void;
    const slot = new Promise<void>((resolve) => {
      finish = resolve;
    });
    // Reserve before the audit write. Even a skipped slot waits for its predecessor.
    this.queue = previous.then(() => slot);
    let cancelled = false;
    const pending = {
      owner,
      cancel: () => {
        cancelled = true;
        finish();
      },
    };
    const earlier = endChat ? [...this.waiting].filter((item) => item.owner === owner) : [];
    if (!endChat) this.waiting.add(pending);
    return {
      run: async (refusal) => {
        if (refusal) return { response: refusal, body: empty };
        if (body?.byteLength)
          return failure("invalid_request", "Computer Use takes no binary input.");
        if (!valid) return failure("invalid_request");
        if (connection !== this.connection) return failure("connection_closed");
        // Once the stop is audited, skip earlier requests still waiting for audit or FIFO access.
        for (const item of earlier) if (this.waiting.delete(item)) item.cancel();
        await previous;
        try {
          const result = await this.onHelper(async (onTimeout) => {
            this.waiting.delete(pending);
            if (connection !== this.connection) throw new ComputerUseError("connection_closed");
            if (cancelled) throw new ComputerUseError("session_expired");
            if (!endChat && this.interrupted) {
              const code = this.interrupted;
              this.interrupted = undefined;
              return {
                response: actionError(
                  code,
                  code === "capture_ended"
                    ? "Screen sharing ended all window sessions. Use the conversation to decide whether to bind a new window."
                    : "The Mac helper stopped responding and all window sessions ended. Decide whether to bind a new window.",
                  { code },
                  "interrupted",
                ),
                body: empty,
              };
            }
            return endChat
              ? this.endChat(owner, onTimeout)
              : operation.run(input, body !== undefined, owner, deadline, onTimeout);
          });
          if (Buffer.byteLength(JSON.stringify(result.response)) > JSON_LIMIT)
            return failure("output_too_large");
          return result;
        } catch (cause) {
          const stepCount =
            action === "computer.act" && Array.isArray(input.steps)
              ? input.steps.length
              : undefined;
          return this.refusal(cause, stepCount);
        }
      },
      release: () => {
        this.waiting.delete(pending);
        finish();
      },
    };
  }

  private onHelper<T>(
    run: (onTimeout: (error: ComputerUseError) => void) => Promise<T>,
  ): Promise<T> {
    // A deadline answers the caller. Only the native reply or disconnect releases the FIFO.
    return new Promise((resolve, reject) => {
      const work = this.helperQueue.then(() => run(reject));
      this.helperQueue = work.then(resolve, reject);
    });
  }

  private async releaseSession(
    helper: Helper,
    id: string,
    session: Session,
    onTimeout: (error: ComputerUseError) => void,
  ): Promise<void> {
    try {
      await helper.bridge.unbind(session.binding, { owner: session.owner, onTimeout });
    } catch (cause) {
      if (!endedBinding.has(errorCode(cause))) throw cause;
    }
    this.check(helper);
    this.forget(id, session);
    if (!this.sessions.size) this.closeHelper();
  }

  private async endChat(
    owner: string,
    onTimeout: (error: ComputerUseError) => void,
  ): Promise<BinaryActionResult> {
    const helper = this.helper;
    let ended = 0;
    let failure: ComputerUseError | undefined;
    if (helper) {
      for (const [id, session] of this.sessions) {
        if (session.owner !== owner) continue;
        try {
          await this.releaseSession(helper, id, session, onTimeout);
          ended++;
        } catch (cause) {
          this.check(helper);
          failure = new ComputerUseError(errorCode(cause), { cause });
        }
      }
    }
    if (failure) throw failure;
    return success({ ended });
  }

  /** The connection to Rome ended: every session ends, and the helper with them. */
  disconnect(): void {
    this.connection += 1;
    for (const item of this.waiting) item.cancel();
    this.waiting.clear();
    this.queue = Promise.resolve();
    this.helperQueue = Promise.resolve();
    this.discovering = undefined;
    this.refreshing = undefined;
    this.closeHelper();
  }

  private refusal(cause: unknown, stepCount?: number): BinaryActionResult {
    if (cause instanceof Refused) return cause.result;
    const code = errorCode(cause);
    if (
      this.helper &&
      (code === "accessibility_permission_required" ||
        code === "screen_recording_permission_required")
    )
      this.permissionCache.invalidate(this.helper.appPath);
    const progress =
      cause instanceof ComputerUseError && cause.completedSteps !== undefined
        ? {
            completedSteps: cause.completedSteps,
            ...(cause.completedSteps === stepCount
              ? { failedPhase: "observe" }
              : { failedStep: cause.completedSteps }),
          }
        : undefined;
    if (code === "window_occluded" && cause instanceof ComputerUseError && cause.occluder) {
      const { occluder } = cause;
      const { app, pid, layer } = occluder;
      // The owner name is only trusted when the helper could not read a bundle ID.
      const permissionAlert = occluder.bundleId
        ? occluder.bundleId === permissionAlertBundleId
        : app === "universalAccessAuthWarn";
      // macOS leaves these alerts up after the grant, and Deny does not revoke it.
      const advice = permissionAlert
        ? "It is a macOS permission alert. If it asks to let Rome Computer Use control this computer using accessibility features, it is left over from the grant: ask the user to click Deny on it; Computer Use stays allowed. Otherwise ask the user to answer it."
        : "If it is a system prompt or alert, ask the user to answer it.";
      const message =
        `window_occluded: ${JSON.stringify(app)} (pid ${pid}, layer ${layer}) covers the target window. ` +
        `${advice} ${windowOccludedRecovery}`;
      return { response: actionError(code, message, { occluder, ...progress }), body: empty };
    }
    if (code === "session_expired" || code === "window_in_use") {
      return {
        response: actionError(
          code,
          errorMessages[code]!,
          { code, ...progress },
          code === "session_expired" ? "stale" : "unavailable",
        ),
        body: empty,
      };
    }
    return code === "capture_limit"
      ? failure("output_too_large", "output_too_large", progress)
      : failure(code, errorMessages[code], progress);
  }

  private async call(
    start: boolean,
    run: (helper: Helper) => Promise<BinaryActionResult>,
  ): Promise<BinaryActionResult> {
    const connection = this.connection;
    const helper = await this.ready(start, connection);
    this.check(helper);
    clearTimeout(helper.timer);
    try {
      return await run(helper);
    } finally {
      if (this.helper === helper) this.idleHelper();
    }
  }

  /** The running helper, ready for a window call, or a refusal saying why it is not. */
  private async ready(start: boolean, connection: number): Promise<Helper> {
    if (this.helper?.bridge.closed) this.closeHelper();
    if (!this.helper) {
      if (!start) throw new ComputerUseError("session_expired");
      await this.launch(connection);
    }
    const helper = this.helper;
    if (!helper || connection !== this.connection) throw new ComputerUseError("connection_closed");
    if (helper.access.status !== "authorized" && start) {
      // Bring the permission guide back for a call that would start work.
      const access = await helper.bridge.openPermissionGuide().catch(() => undefined);
      this.check(helper);
      if (access) this.updateAccess(helper, access);
    }
    if (helper.access.status !== "authorized") {
      this.idleHelper();
      const { missing, guideOpened } = helper.access;
      const names = missing
        .map((name) => (name === "accessibility" ? "Accessibility" : "Screen Recording"))
        .join(" and ");
      throw new Refused(
        failure(
          "needs_system_permission",
          `${names} ${missing.length > 1 ? "are" : "is"} off for Rome Computer Use on this Mac. Ask the person to turn ${missing.length > 1 ? "them" : "it"} on in System Settings.${guideOpened ? " The setup guide is open on the Mac." : " They can run rome-node computer-use setup there for the guide."}`,
          { missing, guideOpened },
        ),
      );
    }
    return helper;
  }

  /** Starts the helper. A connection that ended during a wait closes it and installs nothing. */
  private async launch(connection: number): Promise<Helper> {
    const appPath = await this.findHelper();
    if (connection !== this.connection) throw new ComputerUseError("connection_closed");
    this.permissionCache.invalidate(appPath);
    const blockedPages = await this.deps.blockedPages?.();
    if (connection !== this.connection) throw new ComputerUseError("connection_closed");
    const bridge = await this.deps.launch({
      ...(blockedPages && { blockedPages }),
      appPath,
      startupTimeoutMs: STARTUP_TIMEOUT_MS,
      locale: this.deps.computerUseLocale?.(),
      includeAccess: true,
    });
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
      if (error.code === "capture_ended" || error.code === "request_timeout")
        this.interrupted = error.code;
      this.closeHelper();
    });
    void this.watchAccess(helper);
    return helper;
  }

  private check(helper: Helper): void {
    if (this.helper !== helper || helper.bridge.closed)
      throw new ComputerUseError("session_expired");
  }

  private session(id: string, owner: string): Session {
    const session = this.sessions.get(id);
    if (!session || session.expired || session.owner !== owner)
      throw new ComputerUseError("session_expired");
    return session;
  }

  /** Runs a call on an open session. A helper that lost the window ends the session. */
  private async withSession<T>(
    id: string,
    owner: string,
    run: (session: Session) => Promise<T>,
  ): Promise<T> {
    const session = this.session(id, owner);
    clearTimeout(session.timer);
    session.deadline = undefined;
    try {
      return await run(session);
    } catch (cause) {
      if (!endedBinding.has(errorCode(cause))) throw cause;
      if (this.sessions.get(id) !== session) throw cause;
      this.forget(id, session);
      if (this.sessions.size === 0) this.closeHelper();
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
    if (access.status !== "authorized")
      for (const [id, session] of this.sessions) this.forget(id, session);
    helper.access = access;
    if (access.status !== "authorized") this.idleHelper();
    this.permissionCache.invalidate(helper.appPath);
  }

  /** Restarts a session's idle clock. */
  private touch(id: string, session: Session): void {
    clearTimeout(session.timer);
    session.deadline = this.deps.now() + this.deps.idleMs;
    const expire = () => {
      // Release native state in the same FIFO as window calls.
      void this.onHelper(async () => {
        if (this.sessions.get(id) !== session || session.deadline === undefined) return;
        const remaining = session.deadline - this.deps.now();
        if (remaining > 0) {
          clearTimeout(session.timer);
          session.timer = setTimeout(expire, Math.ceil(remaining)).unref();
          return;
        }
        if (this.sessions.size === 1) {
          this.closeHelper();
          return;
        }
        const helper = this.helper;
        if (!helper) return;
        session.expired = true;
        try {
          // No caller awaits the deadline. Keep the slot until the helper acknowledges the unbind.
          await this.releaseSession(helper, id, session, () => {});
        } catch {
          if (this.sessions.get(id) === session)
            session.timer = setTimeout(expire, this.deps.idleMs).unref();
        }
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

  /** With no session open, the helper exits once it has gone a full idle period without a call. */
  private idleHelper(): void {
    const helper = this.helper;
    if (!helper) return;
    clearTimeout(helper.timer);
    helper.timer = undefined;
    if (this.sessions.size > 0) {
      helper.idleSince = undefined;
      return;
    }
    helper.idleSince ??= this.deps.now();
    const remaining = helper.idleSince + this.deps.idleMs - this.deps.now();
    helper.timer = setTimeout(
      () => {
        void this.onHelper(async () => {
          if (this.helper === helper && this.sessions.size === 0) this.closeHelper();
        });
      },
      Math.max(0, Math.ceil(remaining)),
    ).unref();
  }

  /** Ends every session and the helper. The last permission check stays, so status reads need no new probe. */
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

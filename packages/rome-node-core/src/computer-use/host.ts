import { randomUUID } from "node:crypto";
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
  readComputerUseOptIn,
  setComputerUseOptIn,
  type ComputerUseOptInSource,
} from "./opt-in.js";
import {
  ComputerUseError,
  JSON_LIMIT,
  PNG_LIMIT,
  requestParams,
  type HelperAccess,
  type Results,
} from "./protocol.js";

// Design: docs/design/computer-use.md. Rome calls these actions with
// `rome-node device run <device> computer.<operation>`. Nobody approves a call:
// the macOS permissions are the opt-in, and Stop on the Mac pauses Computer Use
// until the person presses Resume.

/** A session with no window call for this long ends, and the menu bar item goes away. */
const IDLE_MS = 30 * 60_000;
const MAX_BINDINGS = 8;
const MAX_ACTION_IDS = 1024;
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

const stoppedMessage =
  "The person pressed Stop on this Mac. Computer Use stays paused until they press Resume in the Mac's menu bar. Stop and tell them.";

const errorMessages: Partial<Record<ComputerUseError["code"], string>> = {
  computer_use_unsupported_platform: "The Computer Use Helper requires macOS.",
  computer_use_helper_missing: "The Computer Use Helper is missing from this Mac.",
  stopped: stoppedMessage,
  busy: "Another Rome is using Computer Use on this Mac.",
  binding_not_found: "This binding has ended. List the windows and bind one again.",
  action_outcome_unknown:
    "The Helper did not confirm the input outcome. Do not retry with a new action ID.",
  window_occluded: windowOccludedRecovery,
  window_focus_unavailable:
    "Keyboard input requires the bound window to have focus within its app. Focus that window before sending keys, or use an Accessibility action such as set_value or press.",
};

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
  | "onNotice"
>;

export type EnsureComputerUseHelper = (options?: { force?: boolean }) => Promise<boolean>;

export interface HelperOptions {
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

interface Binding {
  nativeId: string;
  window: number;
  actions: Map<string, Promise<Results["act"]>>;
}

/** The helper serving one Rome instance's calls, from its first window call until it ends. */
interface Session {
  peer: string;
  bridge: Bridge;
  appPath: string;
  access: HelperAccess;
  bindings: Map<string, Binding>;
  working: boolean;
  timer?: NodeJS.Timeout;
}

interface Operation {
  usage: string;
  run: (peer: string, args: unknown, binary: boolean) => Promise<BinaryActionResult>;
}

interface PreparedOperation {
  run(refusal?: ActionResponse): Promise<BinaryActionResult>;
  release(): void;
}

export class ComputerUseHost {
  // Disconnect detaches a pending launch before the next connection can start a session.
  private connectionGeneration = 0;
  private session?: Session;
  private starting?: { peer: string; session: Promise<Session> };
  /** Set by Stop on the Mac, cleared by Resume there. */
  private paused = false;
  /** The helper that shows Resume while Computer Use is paused. */
  private pausedHelper?: Promise<Bridge | undefined>;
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

  /** The person turned Computer Use off on this Mac. */
  private optedOut() {
    const state = readComputerUseOptIn();
    return state.version === 1 && !state.optedIn;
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
      run: async (peer, input) => {
        const args = requestParams("windows", input);
        return this.work(peer, true, async (session) =>
          success(await session.bridge.windows(args?.application)),
        );
      },
    },
    "computer.bind": {
      usage: "{window}. Bind a window by its numeric ID.",
      run: async (peer, input) => {
        const { window } = requestParams("bind", input);
        return this.work(peer, true, async (session) => {
          if ([...session.bindings.values()].some((binding) => binding.window === window))
            throw new ComputerUseError("window_already_bound");
          if (session.bindings.size >= MAX_BINDINGS) throw new ComputerUseError("busy");
          const result = await session.bridge.bind(window);
          this.check(session);
          const id = randomUUID();
          session.bindings.set(id, { nativeId: result.binding, window, actions: new Map() });
          return success({ binding: id, window: result.window });
        });
      },
    },
    "computer.unbind": {
      usage: "{binding}. Release the binding.",
      run: async (peer, input) => {
        const { binding: id } = requestParams("unbind", input);
        return this.work(peer, false, async (session) => {
          const binding = this.binding(session, id);
          await session.bridge.unbind(binding.nativeId);
          session.bindings.delete(id);
          return success({ binding: id, released: true });
        });
      },
    },
    "computer.observe": {
      usage:
        "{binding, element?, screenshot?}. Read the AX tree, optionally rooted at an element ref. " +
        "screenshot: true requires binary output (rome-node device run --output FILE) and returns the PNG, at most 1568 pixels on its longest edge.",
      run: async (peer, input, binary) => {
        const { binding: id, element, screenshot } = requestParams("observe", input);
        if (screenshot && !binary)
          return failure(
            "screenshot_requires_binary",
            "Use binary output for screenshots: add --output FILE to rome-node device run.",
          );
        return this.work(peer, false, async (session) => {
          const binding = this.binding(session, id);
          const { screenshot: capture, ...observation } = await session.bridge.observe(
            binding.nativeId,
            { element, screenshot },
          );
          this.check(session);
          if (!capture) return success({ ...observation, binding: id });
          const { png, ...descriptor } = capture;
          if (png.byteLength > PNG_LIMIT) return failure("output_too_large");
          return success({ ...observation, binding: id, screenshot: descriptor }, png);
        });
      },
    },
    "computer.act": {
      usage:
        "{binding, actionId, action, ...}. Use a new UUID actionId per intended action. " +
        "For AX, use {element, action: press|increment|decrement} or {element, action: set_value, value}. " +
        "Use an element ref from observe. value is a string, number, or boolean. " +
        "Input fields by action are click {x, y, button?, clickCount?}, move {x, y}, " +
        "drag {x, y, toX, toY, button?, steps?}, scroll {x, y, deltaX, deltaY}, key_press {key}, " +
        "and type_text {text}. Pointer coordinates use points from the window's top-left corner. " +
        "button is left, right, or middle. clickCount is 1 to 3 and steps is 1 to 60. " +
        "key is a named key such as Enter or a single grapheme. Each input action except type_text " +
        "accepts an optional modifiers array of distinct names (command, control, option, shift). " +
        "On window_occluded, follow error.message. When present, error.details.occluder identifies the window in the way.",
      run: async (peer, input) => {
        if (!isRecord(input)) throw new ComputerUseError("invalid_request");
        const { actionId, ...args } = input;
        if (!isUuid(actionId)) throw new ComputerUseError("invalid_request");
        const { binding: id, ...action } = requestParams("act", args);
        const key = actionId.toLowerCase();
        const session = await this.ready(peer, false);
        const binding = this.binding(session, id);
        let pending = binding.actions.get(key);
        if (!pending) {
          if (session.working || binding.actions.size >= MAX_ACTION_IDS)
            throw new ComputerUseError("busy");
          // Keep the outcome for the binding's lifetime, including an unconfirmed dispatch.
          pending = this.run(session, () =>
            session.bridge.act({ binding: binding.nativeId, ...action }),
          );
          binding.actions.set(key, pending);
        }
        await pending;
        this.check(session);
        return success({ binding: id, actionId: key, dispatched: true });
      },
    },
  } satisfies Record<string, Operation>;

  async info(_peer: string) {
    let optedIn = this.isOptedIn();
    let presentPath = this.installedHelperPath();
    if (
      optedIn &&
      !this.paused &&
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
    const live = this.session?.access.status === "authorized" && !this.session.bridge.closed;
    const installed =
      Boolean(presentPath || this.deps.helperAvailable?.()) || (!this.deps.ensureHelper && live);
    const permitted = presentPath ? this.permissionCache.peek(presentPath)?.result : undefined;
    const state = !installed
      ? "off"
      : this.paused
        ? "stopped"
        : !optedIn
          ? "not_set_up"
          : (permitted ?? live)
            ? "on"
            : "needs_permission";
    const operations = installed ? Object.entries<Operation>(this.operations) : [];
    return {
      capability: {
        id: "computer_use",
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
    if (!Object.hasOwn(this.operations, action)) return;
    const operation: Operation = this.operations[action as keyof typeof this.operations];
    if (isUuid(peer)) peer = peer.toLowerCase();
    return {
      run: async (refusal) => {
        if (refusal) return { response: refusal, body: empty };
        if (body?.byteLength)
          return failure("invalid_request", "Computer Use takes no binary input.");
        try {
          const result = await operation.run(peer, args, body !== undefined);
          if (Buffer.byteLength(JSON.stringify(result.response)) > JSON_LIMIT)
            return failure("output_too_large");
          return result;
        } catch (cause) {
          return this.refusal(cause);
        }
      },
      release() {},
    };
  }

  /** The Rome instances' connection ended: every session ends with it. A Stop still holds. */
  disconnect(): void {
    this.connectionGeneration++;
    this.refreshing = undefined;
    if (this.session) this.end(this.session);
    this.starting = undefined;
  }

  private refusal(cause: unknown): BinaryActionResult {
    if (cause instanceof Refused) return cause.result;
    const code = errorCode(cause);
    if (
      this.session &&
      (code === "accessibility_permission_required" ||
        code === "screen_recording_permission_required")
    )
      this.permissionCache.invalidate(this.session.appPath);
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
      return { response: actionError(code, message, { occluder }), body: empty };
    }
    return code === "capture_limit"
      ? failure("output_too_large")
      : failure(code, errorMessages[code]);
  }

  /** Runs a window call in this peer's session, starting the helper when `start` allows it. */
  private async work(
    peer: string,
    start: boolean,
    run: (session: Session) => Promise<BinaryActionResult>,
  ): Promise<BinaryActionResult> {
    const session = await this.ready(peer, start);
    this.check(session);
    return this.run(session, () => run(session));
  }

  private async run<T>(session: Session, run: () => Promise<T>): Promise<T> {
    if (session.working) throw new ComputerUseError("busy");
    session.working = true;
    this.touch(session);
    try {
      return await run();
    } catch (cause) {
      // A late bind or unbind can leave native state that the host cannot address.
      if (errorCode(cause) === "request_timeout") this.end(session);
      throw cause;
    } finally {
      session.working = false;
    }
  }

  /** The peer's session, ready for a window call, or a refusal saying why it is not. */
  private async ready(peer: string, start: boolean): Promise<Session> {
    if (this.optedOut())
      throw new Refused(failure("computer_use_off", "Computer Use is turned off on this Mac."));
    if (this.paused) {
      this.showPaused();
      throw new ComputerUseError("stopped");
    }
    let session = this.session;
    if (!session && this.starting) {
      if (this.starting.peer !== peer) throw new ComputerUseError("busy");
      session = await this.starting.session;
    }
    if (session && session.peer !== peer) throw new ComputerUseError("busy");
    if (!session) {
      if (!start) throw new ComputerUseError("binding_not_found");
      const starting = { peer, session: this.start(peer) };
      this.starting = starting;
      try {
        session = await starting.session;
      } finally {
        if (this.starting === starting) this.starting = undefined;
      }
    }
    if (this.paused) throw new ComputerUseError("stopped");
    this.check(session);
    if (session.access.status !== "authorized" && start) {
      // Bring the permission guide back for a call that would start work.
      const access = await session.bridge.openPermissionGuide().catch(() => undefined);
      this.check(session);
      if (access) this.updateAccess(session, access);
    }
    if (session.access.status !== "authorized") {
      const { missing, guideOpened } = session.access;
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
    return session;
  }

  private check(session: Session): void {
    if (this.paused) throw new ComputerUseError("stopped");
    if (this.session !== session || session.bridge.closed)
      throw new ComputerUseError("binding_not_found");
  }

  private binding(session: Session, id: string): Binding {
    const binding = session.bindings.get(id);
    if (!binding) throw new ComputerUseError("binding_not_found");
    return binding;
  }

  private async start(peer: string): Promise<Session> {
    const generation = this.connectionGeneration;
    const appPath = await this.findHelper();
    if (generation !== this.connectionGeneration) throw new ComputerUseError("connection_closed");
    this.permissionCache.invalidate(appPath);
    const bridge = await this.deps.launch({
      appPath,
      startupTimeoutMs: STARTUP_TIMEOUT_MS,
      locale: this.deps.computerUseLocale?.(),
      includeAccess: true,
    });
    if (generation !== this.connectionGeneration) {
      bridge.close();
      throw new ComputerUseError("connection_closed");
    }
    const access = bridge.initialAccess;
    if (!access || this.paused) {
      bridge.close();
      throw new ComputerUseError(this.paused ? "stopped" : "method_unavailable");
    }
    const session: Session = {
      peer,
      bridge,
      appPath,
      access,
      bindings: new Map(),
      working: false,
    };
    this.session = session;
    this.touch(session);
    this.recordOptIn();
    bridge.onNotice((notice) => {
      if (notice === "stopped") this.pause();
    });
    bridge.onDisconnect(() => {
      if (this.session === session) this.end(session);
    });
    void this.watchAccess(session);
    return session;
  }

  /** Follows the helper's permission state for as long as the session lasts. */
  private async watchAccess(session: Session): Promise<void> {
    while (this.session === session && !session.bridge.closed) {
      try {
        const next = await session.bridge.accessStatus(session.access.revision, {
          timeoutMs: this.deps.idleMs + 15_000,
        });
        this.updateAccess(session, next);
      } catch (cause) {
        if (errorCode(cause) !== "request_timeout") return;
      }
    }
  }

  private updateAccess(session: Session, access: HelperAccess): void {
    if (this.session !== session || access.revision <= session.access.revision) return;
    // The helper revokes its bindings when a permission goes away.
    if (access.status !== "authorized") session.bindings.clear();
    session.access = access;
    this.permissionCache.invalidate(session.appPath);
  }

  private touch(session: Session): void {
    clearTimeout(session.timer);
    session.timer = setTimeout(() => this.end(session), this.deps.idleMs).unref();
  }

  /** Ends a session. The last permission check stays, so status reads need no new probe. */
  private end(session: Session): void {
    clearTimeout(session.timer);
    session.bindings.clear();
    if (this.session === session) this.session = undefined;
    session.bridge.close();
  }

  /** Stop on the Mac: every session ends, and nothing runs until the person presses Resume. */
  private pause(): void {
    this.paused = true;
    if (this.session) this.end(this.session);
    this.showPaused();
  }

  /** Starts the helper that shows Resume, unless it already runs. */
  private showPaused(): void {
    if (this.pausedHelper) return;
    const shown = (async () => {
      const bridge = await this.deps.launch({
        appPath: await this.findHelper(),
        startupTimeoutMs: STARTUP_TIMEOUT_MS,
        locale: this.deps.computerUseLocale?.(),
        paused: true,
      });
      bridge.onNotice((notice) => {
        if (notice !== "resumed") return;
        this.paused = false;
        bridge.close();
      });
      bridge.onDisconnect(() => {
        if (this.pausedHelper === shown) this.pausedHelper = undefined;
      });
      return bridge;
    })().catch(() => {
      // Without a desktop session the helper cannot show Resume. The next call tries again.
      if (this.pausedHelper === shown) this.pausedHelper = undefined;
      return undefined;
    });
    this.pausedHelper = shown;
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
    this.discovering ??= this.resolveHelper(forProbe)
      .then((path) => {
        this.discoveryRetryAt = -Infinity;
        return path;
      })
      .finally(() => {
        this.discovering = undefined;
      });
    return this.discovering;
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

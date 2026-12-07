import { actionError, isRecord, type ActionResponse, type BinaryActionResult } from "../actions.js";
import { isUuid } from "../frame.js";
import {
  COMPUTER_USE_PROTOCOL,
  type CapabilityState,
  type ComputerUseCapability,
  computerUseActions,
  isComputerUseAction,
  speaksProtocol,
} from "./contract.js";
import { type ConnectOptions, HelperConnection } from "./helper-client.js";
import {
  type Caller,
  ComputerUseError,
  type JsonObject,
  JSON_LIMIT,
  type Method,
  type MissingPermission,
  PNG_LIMIT,
  requestParams,
} from "./protocol.js";

const INFO_WAIT_MS = 1500;
const WATCH_MS = 25_000;
const RETRY_MS = 5_000;
const MAX_ACTION_IDS = 1024;
/**
 * The helper's refusals that come before it sends any input. `blocked_app` and `lease_ended` are
 * left out: they can also stop an act between batches, after some input was sent.
 */
const REFUSED_BEFORE_INPUT = new Set<string>([
  "not_admitted",
  "stopped",
  "restarted",
  "needs_system_permission",
  "capped",
  "busy",
  "upgrade_required",
]);
const empty = new Uint8Array();
const permissionAlertBundleId = "com.apple.accessibility.universalAccessAuthWarn";

function success(result: unknown, body: Uint8Array = empty): BinaryActionResult {
  return { response: { type: "response", ok: true, result }, body };
}

function failure(code: string, message = code, details?: Record<string, unknown>) {
  return { response: actionError(code, message, details), body: empty };
}

const windowOccludedRecovery =
  "Once the blocker is gone, observe the target and determine what the action already did. " +
  "Do only the remaining work. If you cannot tell what already happened, ask the user.";

const errorMessages: Partial<Record<ComputerUseError["code"], string>> = {
  computer_use_unsupported_platform: "Computer Use requires macOS.",
  computer_use_helper_missing: "The Computer Use helper is missing from this Mac.",
  not_admitted:
    "This Mac does not let this program use Computer Use. The person can turn on Allow any caller in the Rome app's settings or with rome-node computer-use allow-any-caller on.",
  stopped: "The person stopped Computer Use. Ask them to send a new message before trying again.",
  restarted:
    "Computer Use restarted on this Mac. Ask the person to send a new message before trying again.",
  blocked_app: "This app is closed to Computer Use.",
  capped: "This turn has used the Mac for 4 hours. Ask the person to send a new message.",
  busy: "Another chat is using this Mac.",
  action_outcome_unknown:
    "The helper did not confirm the input outcome. Do not retry with a new action ID.",
  window_occluded: windowOccludedRecovery,
  window_focus_unavailable:
    "Keyboard input requires the bound window to have focus within its app. Focus that window before sending keys, or use an Accessibility action such as set_value or press.",
};

const permissionNames = { accessibility: "Accessibility", screen_recording: "Screen Recording" };

function missingPermissions(missing: MissingPermission[] = []): string {
  const names = missing.map((name) => permissionNames[name]).join(" and ");
  return `${names || "A macOS permission"} ${missing.length > 1 ? "are" : "is"} off for Rome Computer Use.`;
}

const callerNames: Record<Caller["kind"], string> = {
  rome_app: "the Rome app",
  cli: "rome-node",
  other: "this program",
};

const usage: Record<(typeof computerUseActions)[number], string> = {
  "computer.windows":
    "{protocol: 2, lease, application?}. List windows, optionally filtered by application.",
  "computer.bind": "{protocol: 2, lease, window}. Bind a window by its numeric ID.",
  "computer.unbind": "{protocol: 2, lease, binding}. Release the binding.",
  "computer.observe":
    "{protocol: 2, lease, binding, element?, screenshot?}. Read the AX tree, optionally rooted at an element ref. " +
    "screenshot: true requires a binary request frame and returns raw PNG bytes in the response body.",
  "computer.act":
    "{protocol: 2, lease, binding, actionId, action, ...}. Use a new UUID actionId per intended action. " +
    "For AX, use {element, action: press|increment|decrement} or {element, action: set_value, value}. " +
    "Use an element ref from observe. value is a string, number, or boolean. " +
    "Input fields by action are click {x, y, button?, clickCount?}, move {x, y}, " +
    "drag {x, y, toX, toY, button?, steps?}, scroll {x, y, deltaX, deltaY}, key_press {key}, " +
    "and type_text {text}. Pointer coordinates use points from the window's top-left corner. " +
    "button is left, right, or middle. clickCount is 1 to 3 and steps is 1 to 60. " +
    "key is a named key such as Enter or a single grapheme. Each input action except type_text " +
    "accepts an optional modifiers array of distinct names (command, control, option, shift). " +
    "On window_occluded, follow error.message. When present, error.details.occluder identifies the window in the way.",
  "computer.release": "{protocol: 2, lease}. End the chat's lease and release its windows.",
  "computer.watch":
    "{protocol: 2, after?}. Answers the helper's stop mark once it differs from after, or after 25 s.",
};

export interface ComputerUseHostOptions {
  /** Who connects to the helper. The Rome app is admitted by its signature. */
  caller?: Caller;
  locale?: () => string | undefined;
  /** Stages the helper and starts its launch agent. Resolves false when it cannot. */
  ensureHelper?: (options?: { force?: boolean }) => Promise<boolean>;
}

interface HostDeps extends Required<Pick<ComputerUseHostOptions, "caller">> {
  locale?: () => string | undefined;
  ensureHelper?: ComputerUseHostOptions["ensureHelper"];
  platform: NodeJS.Platform;
  connect: (options: ConnectOptions) => Promise<HelperConnection>;
  now: () => number;
  infoWaitMs: number;
  watchMs: number;
}

/** The helper connection of one Core peer. Each Rome instance has its own. */
interface Peer {
  connection?: HelperConnection;
  opening?: Promise<HelperConnection>;
  retryAt: number;
  actions: Map<string, Promise<JsonObject>>;
}

interface PreparedOperation {
  run(refusal?: ActionResponse): Promise<BinaryActionResult>;
  release(): void;
}

type WindowAction = Exclude<(typeof computerUseActions)[number], "computer.watch">;
const methods: Record<WindowAction, Exclude<Method, "hello">> = {
  "computer.windows": "windows",
  "computer.bind": "bind",
  "computer.unbind": "unbind",
  "computer.observe": "observe",
  "computer.act": "act",
  "computer.release": "release",
};

export class ComputerUseHost {
  private readonly peers = new Map<string, Peer>();
  private readonly watchers = new Set<() => void>();
  private readonly deps: HostDeps;

  constructor(deps: Partial<HostDeps> = {}) {
    this.deps = {
      caller: { kind: "cli", version: "unknown" },
      platform: process.platform,
      connect: (options) => HelperConnection.open(options),
      now: () => performance.now(),
      infoWaitMs: INFO_WAIT_MS,
      watchMs: WATCH_MS,
      ...deps,
    };
  }

  async info(peerId: string): Promise<{
    capability: ComputerUseCapability;
    actions: string[];
    usage: Record<string, string>;
  }> {
    const supported = this.deps.platform === "darwin";
    const { state, stopMark } = supported
      ? await this.state(this.peer(peerId))
      : { state: "off" as const };
    return {
      capability: {
        id: "computer_use",
        prefix: "computer",
        title: "Window Control",
        personal: true,
        protocol: COMPUTER_USE_PROTOCOL,
        state,
        ...(stopMark && { stopMark }),
        actions: [...computerUseActions],
      },
      actions: supported ? [...computerUseActions] : [],
      usage: supported ? { ...usage } : {},
    };
  }

  /** The capability state from the helper. A helper not reached within a moment reads as off. */
  private async state(peer: Peer): Promise<{ state: CapabilityState; stopMark?: string }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const connection = await Promise.race([
      this.deps.now() < peer.retryAt && !peer.connection
        ? Promise.resolve(undefined)
        : this.connection(peer, false).catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), this.deps.infoWaitMs);
      }),
    ]).finally(() => clearTimeout(timer));
    if (!connection) return { state: "off" };
    try {
      const state = await connection.call("state", undefined, { timeoutMs: this.deps.infoWaitMs });
      return {
        state:
          state.permissions.accessibility && state.permissions.screenRecording
            ? "on"
            : "needs_permission",
        stopMark: state.stopMark,
      };
    } catch {
      return { state: "off", stopMark: connection.stopMark || undefined };
    }
  }

  private peer(id: string): Peer {
    if (isUuid(id)) id = id.toLowerCase();
    let peer = this.peers.get(id);
    if (!peer) {
      peer = { retryAt: -Infinity, actions: new Map() };
      this.peers.set(id, peer);
    }
    return peer;
  }

  /**
   * The peer's helper connection. Only a call may stage and start the helper and ask the person
   * about Allow any caller (`ensure`), so a `system.info` poll never installs anything on a Mac
   * that has not used Computer Use, and never raises a question.
   */
  private async connection(peer: Peer, ensure = true): Promise<HelperConnection> {
    if (peer.connection && !peer.connection.closed) return peer.connection;
    if (this.deps.platform !== "darwin")
      throw new ComputerUseError("computer_use_unsupported_platform");
    const opening = peer.opening;
    if (opening) {
      const connection = await opening.catch((cause) => {
        if (!ensure) throw cause;
      });
      if (connection) return connection;
      if (peer.opening) return this.connection(peer, ensure);
    }
    const next = this.open(peer, ensure).finally(() => {
      if (peer.opening === next) peer.opening = undefined;
    });
    peer.opening = next;
    return next;
  }

  private async open(peer: Peer, ensure: boolean): Promise<HelperConnection> {
    try {
      const ensureHelper = ensure ? this.deps.ensureHelper : undefined;
      if (ensureHelper && !(await ensureHelper()))
        throw new ComputerUseError("computer_use_helper_missing");
      // Only a call may raise the Allow any caller question. A `system.info` poll or a watch never does.
      const options: ConnectOptions = {
        caller: this.deps.caller,
        locale: this.deps.locale?.(),
        ...(!ensure && { ask: false }),
      };
      let connection: HelperConnection;
      try {
        connection = await this.deps.connect(options);
      } catch (cause) {
        // A helper that stopped or was removed comes back after staging and loading again.
        if (
          !ensureHelper ||
          !(cause instanceof ComputerUseError) ||
          cause.code !== "helper_unavailable" ||
          !(await ensureHelper({ force: true }))
        )
          throw cause;
        connection = await this.deps.connect(options);
      }
      if (!this.peersHave(peer)) {
        connection.close();
        throw new ComputerUseError("connection_closed");
      }
      peer.connection = connection;
      peer.retryAt = -Infinity;
      connection.onStopMark(() => this.wake());
      connection.onClose(() => {
        if (peer.connection === connection) peer.connection = undefined;
        this.wake();
      });
      return connection;
    } catch (cause) {
      peer.retryAt = this.deps.now() + RETRY_MS;
      throw cause;
    }
  }

  private peersHave(peer: Peer): boolean {
    for (const value of this.peers.values()) if (value === peer) return true;
    return false;
  }

  private wake(): void {
    for (const watcher of [...this.watchers]) watcher();
  }

  prepare(
    action: string,
    peerId: string,
    args: unknown,
    body?: Uint8Array,
  ): PreparedOperation | undefined {
    if (!action.startsWith("computer.")) return;
    const fixed = (result: BinaryActionResult): PreparedOperation => ({
      run: async (refusal) => (refusal ? { response: refusal, body: empty } : result),
      release() {},
    });
    if (!speaksProtocol(action, args)) {
      const newer =
        isComputerUseAction(action) &&
        isRecord(args) &&
        typeof args.protocol === "number" &&
        args.protocol > COMPUTER_USE_PROTOCOL;
      return fixed(
        failure(
          "upgrade_required",
          newer
            ? `Update ${callerNames[this.deps.caller.kind]} on this Mac. Rome sent a newer Computer Use protocol than it speaks.`
            : `This Mac speaks Computer Use protocol ${COMPUTER_USE_PROTOCOL}. Update Rome, which sent an older call.`,
        ),
      );
    }
    if (body?.byteLength)
      return fixed(failure("invalid_request", "Computer Use takes no binary input."));
    const peer = this.peer(peerId);
    const input = args as JsonObject;
    return {
      run: async (refusal) => {
        if (refusal) return { response: refusal, body: empty };
        try {
          const result =
            action === "computer.watch"
              ? await this.watch(peer, input.after as string | undefined)
              : await this.call(peer, action as WindowAction, input, body !== undefined);
          if (Buffer.byteLength(JSON.stringify(result.response)) > JSON_LIMIT)
            return failure("output_too_large");
          return result;
        } catch (cause) {
          return this.refused(cause, peer);
        }
      },
      release() {},
    };
  }

  private async watch(peer: Peer, after: string | undefined): Promise<BinaryActionResult> {
    const connection = await this.connection(peer, false);
    if (after === undefined || connection.stopMark !== after)
      return success({ stopMark: connection.stopMark });
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.watchers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, this.deps.watchMs);
      this.watchers.add(done);
    });
    if (connection.closed) throw new ComputerUseError("helper_unavailable");
    return success({ stopMark: connection.stopMark });
  }

  private async call(
    peer: Peer,
    action: WindowAction,
    input: JsonObject,
    binary: boolean,
  ): Promise<BinaryActionResult> {
    const { protocol: _protocol, actionId, ...params } = input;
    const method = methods[action];
    if (method === "act" && !isUuid(actionId)) throw new ComputerUseError("invalid_request");
    if (method !== "act" && actionId !== undefined) throw new ComputerUseError("invalid_request");
    requestParams(method, params);
    if (method === "observe" && params.screenshot === true && !binary)
      return failure("screenshot_requires_binary", "Use binary output for screenshots.");
    const connection = await this.connection(peer);
    const withMark = (result: object) => ({ ...result, stopMark: connection.stopMark });
    switch (method) {
      case "observe": {
        const { screenshot, ...observation } = await connection.observe(
          params as Parameters<HelperConnection["observe"]>[0],
        );
        if (!screenshot) return success(withMark(observation));
        const { png, ...descriptor } = screenshot;
        if (png.byteLength > PNG_LIMIT) return failure("output_too_large");
        return success(withMark({ ...observation, screenshot: descriptor }), png);
      }
      case "act": {
        // The same action ID always answers with the first outcome, so a retry never acts twice.
        const key = (actionId as string).toLowerCase();
        let pending = peer.actions.get(key);
        if (!pending) {
          if (peer.actions.size >= MAX_ACTION_IDS)
            peer.actions.delete(peer.actions.keys().next().value!);
          pending = connection.call("act", params as never) as Promise<JsonObject>;
          peer.actions.set(key, pending);
          // A refusal before any input was sent leaves nothing to repeat, so a retry with this ID asks the helper again.
          const sent = pending;
          sent.catch((error) => {
            if (
              error instanceof ComputerUseError &&
              REFUSED_BEFORE_INPUT.has(error.code) &&
              peer.actions.get(key) === sent
            )
              peer.actions.delete(key);
          });
        }
        const result = await pending;
        return success(withMark({ binding: result.binding, actionId: key, dispatched: true }));
      }
      default:
        return success(withMark(await connection.call(method, params as never)));
    }
  }

  private refused(cause: unknown, peer: Peer): BinaryActionResult {
    const error =
      cause instanceof ComputerUseError ? cause : new ComputerUseError("internal_error", { cause });
    const { code } = error;
    const stopMark = peer.connection?.stopMark || undefined;
    const { occluder, update: _update, helperProtocol: _protocol, ...rest } = error.details;
    const details = { ...rest, ...(stopMark && { stopMark }) };
    const extra = Object.keys(details).length ? details : undefined;
    if (code === "upgrade_required")
      return failure(
        code,
        error.details.update === "helper"
          ? "The Rome Computer Use helper on this Mac is older than this program. Update the Rome app or rome-node, whichever installed it."
          : `Update ${callerNames[this.deps.caller.kind]} on this Mac. Its Computer Use helper speaks a newer protocol.`,
        extra,
      );
    if (code === "needs_system_permission")
      return failure(code, missingPermissions(error.details.missing), extra);
    if (code === "lease_ended")
      return failure(
        code,
        `The lease ended: ${error.details.reason}. Bind and observe again, then use a new actionId for any input still needed.`,
        extra,
      );
    if (code === "window_occluded" && occluder) {
      const { app, pid, layer } = occluder;
      // The owner name is only trusted when the helper could not read a bundle ID.
      const permissionAlert = occluder.bundleId
        ? occluder.bundleId === permissionAlertBundleId
        : app === "universalAccessAuthWarn";
      // macOS leaves these alerts up after the grant, and Deny does not revoke it.
      const advice = permissionAlert
        ? "It is a macOS permission alert. If it asks to let Rome Computer Use control this computer using accessibility features, it is left over from the grant: ask the user to click Deny on it; Computer Use stays allowed. Otherwise ask the user to answer it."
        : "If it is a system prompt or alert, ask the user to answer it.";
      return failure(
        code,
        `window_occluded: ${JSON.stringify(app)} (pid ${pid}, layer ${layer}) covers the target window. ` +
          `${advice} ${windowOccludedRecovery}`,
        { ...details, occluder },
      );
    }
    if (code === "capture_limit") return failure("output_too_large", "output_too_large", extra);
    return failure(code, errorMessages[code] ?? code, extra);
  }

  /** Closes every helper connection. The helper ends their leases as disconnected. */
  disconnect(): void {
    const peers = [...this.peers.values()];
    this.peers.clear();
    for (const peer of peers) peer.connection?.close();
    this.wake();
  }
}

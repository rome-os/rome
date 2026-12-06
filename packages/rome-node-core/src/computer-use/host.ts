import {
  createHash,
  createPublicKey,
  randomBytes,
  randomUUID,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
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
  type AuthorizationChallenge,
  type ControllerClaim,
  type ConsentScope,
  isConsentScope,
  ComputerUseError,
  isController,
  JSON_LIMIT,
  PNG_LIMIT,
  requestParams,
  type Results,
  type HelperAccess,
  type MissingPermission,
} from "./protocol.js";

const CONSENT_TTL_MS = 180_000;
// The helper can still be opening the permission guide after a timely Allow.
const CONSENT_REPLY_GRACE_MS = 10_000;
const SYSTEM_PERMISSION_TTL_MS = 300_000;
const TERMINAL_TTL_MS = 600_000;
const MAX_REQUESTS_PER_PEER = 64;
const SESSION_TTL_MS = 5 * 60_000;
const MAX_PEERS = 8;
const MAX_BINDINGS = 8;
const MAX_ACTION_IDS = 1024;
const STOP_TIMEOUT_MS = 1000;
const COLD_PROBE_WAIT_MS = 1500;
const empty = new Uint8Array();
const permissionAlertBundleId = "com.apple.accessibility.universalAccessAuthWarn";

function success(result: unknown, body: Uint8Array = empty): BinaryActionResult {
  return { response: { type: "response", ok: true, result }, body };
}

function failure(code: string, detail = code): BinaryActionResult {
  return { response: actionError(code, detail), body: empty };
}

function issueToken() {
  const token = randomBytes(32).toString("base64url");
  return { token, digest: createHash("sha256").update(token).digest() };
}

function matchesToken(input: unknown, digest?: Buffer): boolean {
  return (
    !!digest &&
    typeof input === "string" &&
    input.length === 43 &&
    timingSafeEqual(createHash("sha256").update(input).digest(), digest)
  );
}

interface ScopedAccess {
  scope: ConsentScope;
  requestDigest?: Buffer;
  grant?: { digest: Buffer; instance: string };
  expiresAt?: number;
}

interface RetainedRequest {
  outcome: TerminalRecord;
  requestDigest?: Buffer;
  grant?: { digest: Buffer; deadline: number };
}

function namespace(peer: string, scope?: ConsentScope): string {
  return JSON.stringify([peer, scope?.scopeId ?? null]);
}

interface AccessRequest {
  controller?: ControllerClaim;
  challengeId?: string;
  signature?: unknown;
}

function accessRequest(
  args: unknown,
  peer: string,
  deviceId?: () => string | undefined,
): AccessRequest | undefined {
  if (args === undefined) return {};
  if (!isRecord(args)) return;
  const keys = Object.keys(args);
  if (!keys.length) return {};
  if (keys.length === 2 && isUuid(args.challengeId) && Object.hasOwn(args, "signature"))
    return { challengeId: args.challengeId, signature: args.signature };
  if (
    keys.length !== 1 ||
    !isRecord(args.controller) ||
    Object.keys(args.controller).some(
      (key) => !["publicKey", "label", "certificateChain"].includes(key),
    )
  )
    return;
  const claim = {
    label: "Remote controller",
    ...args.controller,
    scope: "remote",
    ...(args.controller.certificateChain !== undefined && { nodeId: deviceId?.(), peerId: peer }),
  };
  if (isController(claim)) return { controller: claim };
}

function errorCode(cause: unknown): ComputerUseError["code"] {
  return cause instanceof ComputerUseError ? cause.code : "internal_error";
}

const windowOccludedRecovery =
  "Once the blocker is gone, observe the target and determine what the action already did. " +
  "Do only the remaining work. If you cannot tell what already happened, ask the user.";

const errorMessages: Partial<Record<ComputerUseError["code"], string>> = {
  computer_use_unsupported_platform: "The Computer Use Helper requires macOS.",
  computer_use_helper_missing: "The Computer Use Helper is missing from this Mac.",
  action_outcome_unknown:
    "The Helper did not confirm the input outcome. Do not retry with a new action ID.",
  window_occluded: windowOccludedRecovery,
  window_focus_unavailable:
    "Keyboard input requires the bound window to have focus within its app. Focus that window before sending keys, or use an Accessibility action such as set_value or press.",
};

type Bridge = Pick<
  ComputerUseBridge,
  | "verifiedOrigin"
  | "initialAccess"
  | "authorization"
  | "accessStatus"
  | "openPermissionGuide"
  | "instanceId"
  | "helperPid"
  | "closed"
  | "windows"
  | "bind"
  | "unbind"
  | "observe"
  | "act"
  | "cancel"
  | "status"
  | "close"
  | "onDisconnect"
  | "onCancelRequested"
> & { scopedConsent?: boolean };

export type EnsureComputerUseHelper = (options?: { force?: boolean }) => Promise<boolean>;

export interface HelperOptions {
  deviceId?: () => string | undefined;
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
  consentTtlMs: number;
  permissionTtlMs: number;
  terminalTtlMs: number;
  sessionTtlMs: number;
  now: () => number;
  isProcessAlive: (pid: number) => boolean;
  stopPollMs: number;
}

interface Binding {
  nativeId: string;
  window: number;
  instance: string;
  actions: Map<string, Promise<Results["act"]>>;
}

type StopResult = Results["cancel"];
const stopRequested: StopResult = { stop: "cancel_requested", reason: "session_stopped" };
const stopConfirmed: StopResult = { stop: "stop_confirmed", reason: "session_stopped" };

type TerminalStatus = "consent_denied" | "consent_expired" | "permissions_expired" | "cancelled";
type ChallengePhase = AuthorizationChallenge & {
  status: "challenge_required";
  challengeId: string;
  hostPid: number;
};
type Phase = ChallengePhase | { status: "pending_consent" } | HelperAccess;

interface TerminalRecord {
  status: TerminalStatus;
  requestId: string;
  revision: number;
  missing?: MissingPermission[];
  reason?: ComputerUseError["code"];
}

interface PendingRestart {
  key: string;
  waiting: number;
  session?: Session;
}

interface Session {
  key: string;
  scoped?: ScopedAccess;
  requestId: string;
  revision: number;
  phase?: Phase;
  handshake?: {
    fail: (error: ComputerUseError) => void;
    answer?: (signature: unknown) => void;
  };
  refocusing?: Promise<void>;
  peer: string;
  launch: AbortController;
  bindings: Map<string, Binding>;
  revokedBindings?: Set<string>;
  pending: number;
  working: boolean;
  expiresAt: number;
  timer?: NodeJS.Timeout;
  appPath?: string;
  bridge?: Bridge;
  stop?: Promise<StopResult>;
  stopped?: StopResult;
}

interface Operation {
  usage: string;
  urgent?: true;
  run: (
    session: Session | undefined,
    args: unknown,
    binary: boolean,
    peer: string,
  ) => Promise<BinaryActionResult>;
}

interface PreparedOperation {
  run(refusal?: ActionResponse): Promise<BinaryActionResult>;
  release(): void;
}

export class ComputerUseHost {
  private connectionId = randomUUID();
  private readonly sessions = new Map<string, Session>();
  private readonly peerSlots = new Map<string, Session>();
  private readonly pendingRestarts = new Map<string, PendingRestart>();
  private readonly history = new Map<string, Map<string, RetainedRequest>>();
  private readonly recentLaunches = new Map<string, number>();
  private readonly windows = new Map<number, Session>();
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
      consentTtlMs: CONSENT_TTL_MS,
      permissionTtlMs: SYSTEM_PERMISSION_TTL_MS,
      terminalTtlMs: TERMINAL_TTL_MS,
      sessionTtlMs: SESSION_TTL_MS,
      now: () => performance.now(),
      isProcessAlive: (pid) => {
        if (!Number.isInteger(pid) || pid <= 0) return false;
        try {
          process.kill(pid, 0);
          return true;
        } catch (cause) {
          return (cause as NodeJS.ErrnoException).code === "EPERM";
        }
      },
      stopPollMs: 200,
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

  private remoteOptedOut() {
    const state = readComputerUseOptIn();
    return state.version === 1 && !state.optedIn;
  }

  private checkRemoteOptOut() {
    if (this.remoteOptedOut()) throw new ComputerUseError("consent_denied");
  }

  private recordOptIn(source: ComputerUseOptInSource) {
    if (this.deps.setOptedIn) this.deps.setOptedIn(true, source);
    else setComputerUseOptIn(true, { source });
  }

  private restoreOptIn() {
    try {
      this.recordOptIn("existing_grant");
    } catch {
      // An unwritable preference leaves background probes disabled.
    }
  }

  private readonly operations = {
    "computer.request_access": {
      usage:
        "{} requests local approval. With {controller: {publicKey, label?, certificateChain?}}, check the v2 nodeId and peerId against the target device and your own peer ID before signing. Sign for remote scope and session_only, then send {challengeId, signature}. Add scope {scopeId, chatName?, instanceId?, instanceName?} for chat approval. Keep the returned requestId and requestToken for status and the signature reply.",
      run: async (session, input) => {
        this.checkRemoteOptOut();
        // prepare validates the request before reserving or replacing a session.
        const args = input as AccessRequest;
        if (args.challengeId !== undefined) {
          if (
            !session?.handshake?.answer ||
            session.phase?.status !== "challenge_required" ||
            args.challengeId !== session.phase.challengeId
          )
            throw new ComputerUseError("auth_failed");
          const { answer } = session.handshake;
          session.handshake = undefined;
          try {
            answer(args.signature);
          } catch {
            this.remove(session, "cancelled", "auth_failed");
            throw new ComputerUseError("auth_failed");
          }
          session.phase = { status: "pending_consent" };
          session.revision++;
          this.deadline(session, this.deps.consentTtlMs + CONSENT_REPLY_GRACE_MS);
          return success(this.snapshot(session));
        }
        if (!session) throw new ComputerUseError("busy");
        if (!session.phase && !session.handshake) {
          this.checkLaunchAdmission(session);
          const appPath = await this.findHelper();
          this.check(session);
          this.checkRemoteOptOut();
          // Concurrent requests share discovery. Only the first continuation launches.
          if (!session.phase && !session.handshake) {
            this.recordLaunch(session.peer);
            if (args.controller) return this.challenge(session, appPath, args.controller);
            session.phase = { status: "pending_consent" };
            this.deadline(session, this.deps.consentTtlMs + CONSENT_REPLY_GRACE_MS);
            if (session.scoped) {
              await new Promise<void>((resolve, reject) => {
                void this.start(session, appPath, undefined, { resolve, reject });
              });
              this.check(session);
              return success(this.snapshot(session));
            }
            void this.start(session, appPath);
          }
        }
        if (args.controller || !session.phase) throw new ComputerUseError("busy");
        if (
          session.bridge &&
          (session.phase.status === "authorized" ||
            session.phase.status === "needs_system_permission")
        ) {
          session.refocusing ??= session.bridge
            .openPermissionGuide()
            .then((access) => {
              this.check(session);
              this.updateAccess(session, access);
            })
            .finally(() => {
              session.refocusing = undefined;
            });
          if (session.phase.status === "authorized" || session.revokedBindings) {
            await session.refocusing;
            this.check(session);
          } else void session.refocusing.catch(() => {});
        }
        return success(this.snapshot(session));
      },
    },
    "computer.status": {
      usage:
        "{requestId?}. Read the active legacy request or a retained outcome for this peer. Scoped polling requires scope, requestId and requestToken or grantToken. The first authorized poll with requestToken receives grantToken.",
      run: async (_session, input, _binary, peer) => {
        if (
          input !== undefined &&
          (!isRecord(input) ||
            Object.keys(input).some((key) => key !== "requestId") ||
            (input.requestId !== undefined && typeof input.requestId !== "string"))
        )
          throw new ComputerUseError("invalid_request");
        const requestId = isRecord(input) ? (input.requestId as string | undefined) : undefined;
        const active = this.sessions.get(namespace(peer));
        if (active?.phase && (requestId === undefined || requestId === active.requestId)) {
          if (this.deps.now() < active.expiresAt) return success(this.snapshot(active));
          if (requestId !== undefined) return success(this.outcome(active, this.expiry(active)));
        }
        return success(
          requestId === undefined
            ? { status: "idle" }
            : (this.history.get(namespace(peer))?.get(requestId)?.outcome ?? {
                status: "not_found",
                requestId,
              }),
        );
      },
    },
    "computer.windows": {
      usage: "{application?}. List windows, optionally filtered by application.",
      run: async (session, input) => {
        const args = requestParams("windows", input);
        const active = this.requireSession(session);
        return this.work(active, async (bridge) => {
          const result = await bridge.windows(args?.application);
          this.check(active);
          return success(result);
        });
      },
    },
    "computer.bind": {
      usage: "{window}. Bind a window by its numeric ID.",
      run: async (session, input) => {
        const { window } = requestParams("bind", input);
        return this.bind(this.requireSession(session), window);
      },
    },
    "computer.unbind": {
      usage: "{binding}. Release the binding.",
      run: async (session, input) => {
        const { binding: id } = requestParams("unbind", input);
        const { active, binding, bridge } = this.bound(session, id);
        return this.work(active, async () => {
          await this.changeBinding(active, () => bridge.unbind(binding.nativeId));
          this.check(active);
          this.releaseBinding(active, id);
          return success({ binding: id, released: true });
        });
      },
    },
    "computer.observe": {
      usage:
        "{binding, element?, screenshot?}. Read the AX tree, optionally rooted at an element ref. " +
        "screenshot: true requires a binary request frame and returns raw PNG bytes in the response body.",
      run: async (session, input, binary) => {
        const { binding: id, element, screenshot } = requestParams("observe", input);
        if (screenshot && !binary)
          return failure("screenshot_requires_binary", "Use binary output for screenshots.");
        const { active, binding, bridge } = this.bound(session, id);
        return this.work(active, async () => {
          const { screenshot: capture, ...observation } = await bridge.observe(binding.nativeId, {
            element,
            screenshot,
          });
          this.check(active);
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
      run: async (session, input) => {
        if (!isRecord(input)) throw new ComputerUseError("invalid_request");
        const { actionId, ...args } = input;
        if (!isUuid(actionId)) throw new ComputerUseError("invalid_request");
        const { binding: id, ...action } = requestParams("act", args);
        if (session) this.check(session);
        if (
          session?.revokedBindings?.has(id) &&
          session.phase?.status === "needs_system_permission"
        )
          throw new ComputerUseError(
            session.phase.missing.includes("accessibility")
              ? "accessibility_permission_required"
              : "screen_recording_permission_required",
          );
        const { active, binding, bridge } = this.bound(session, id);
        const key = actionId.toLowerCase();
        let pending = binding.actions.get(key);
        if (!pending) {
          if (active.working || binding.actions.size >= MAX_ACTION_IDS)
            throw new ComputerUseError("busy");
          // Keep the outcome for the full binding lifetime, including an unconfirmed dispatch.
          pending = this.work(active, () => bridge.act({ binding: binding.nativeId, ...action }));
          binding.actions.set(key, pending);
        }
        await pending;
        this.check(active);
        return success({ binding: id, actionId: key, dispatched: true });
      },
    },
    "computer.cancel": {
      usage:
        "No arguments for legacy access. For scoped access send {scope, requestId, requestToken} or {scope, grantToken}. Stop input and return the stop status.",
      urgent: true,
      run: async (session) => success(await this.cancel(session)),
    },
  } satisfies Record<string, Operation>;

  async info(peer: string) {
    if (isUuid(peer)) peer = peer.toLowerCase();
    const legacyKey = namespace(peer);
    let optedIn = this.isOptedIn();
    let presentPath = this.installedHelperPath();
    if (
      optedIn &&
      !this.sessions.get(legacyKey)?.stop &&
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
    const legacy = this.sessions.get(legacyKey);
    const stopped = Boolean(legacy?.stop);
    const live = legacy?.phase?.status === "authorized" && !legacy.bridge?.closed;
    const installed =
      Boolean(presentPath || this.deps.helperAvailable?.()) || (!this.deps.ensureHelper && live);
    const permitted = presentPath ? this.permissionCache.peek(presentPath)?.result : undefined;
    const state =
      stopped || !installed
        ? "off"
        : !optedIn
          ? "not_set_up"
          : (permitted ?? live)
            ? "on"
            : "needs_permission";
    const operations = Object.entries<Operation>(this.operations);
    const advertised = installed
      ? operations.filter(
          ([name, operation]) =>
            !stopped ||
            operation.urgent ||
            name === "computer.request_access" ||
            name === "computer.status",
        )
      : [];
    return {
      ...(installed && (optedIn || !this.remoteOptedOut()) && { computerUseScopeVersion: 1 }),
      capability: {
        id: "computer_use",
        connectionId: this.connectionId,
        prefix: "computer",
        title: "Window Control",
        state,
        optedIn,
        personal: true,
        controllerAuthVersions: [1],
        actions: Object.keys(this.operations),
      },
      actions: advertised.map(([action]) => action),
      usage: Object.fromEntries(advertised.map(([action, { usage }]) => [action, usage])),
    };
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

  prepare(
    action: string,
    peer: string,
    args: unknown,
    body?: Uint8Array,
  ): PreparedOperation | undefined {
    // A legacy host cannot dispatch this name, even if it replaces the probed host in transit.
    if (action.startsWith("computer.scoped.")) {
      if (!isRecord(args) || !isConsentScope(args.scope) || args.connectionId !== this.connectionId)
        return { run: async () => failure("connection_replaced"), release() {} };
      const { connectionId: _connection, ...scoped } = args;
      args = scoped;
      action = `computer.${action.slice("computer.scoped.".length)}`;
    }
    if (!Object.hasOwn(this.operations, action)) return;
    const operation: Operation = this.operations[action as keyof typeof this.operations];
    if (isUuid(peer)) peer = peer.toLowerCase();
    const refusal = (result: BinaryActionResult): PreparedOperation => ({
      run: async () => result,
      release() {},
    });
    const requesting = action === "computer.request_access";
    const status = action === "computer.status";
    const envelope = isRecord(args) ? args : {};
    const { scope, requestToken, grantToken, requestId, ...scopedParams } = envelope;
    if (
      (scope !== undefined && !isConsentScope(scope)) ||
      ("scope" in envelope && scope === undefined)
    )
      return refusal(failure("invalid_request"));
    if (!scope && ("requestToken" in envelope || "grantToken" in envelope))
      return refusal(status ? success({ status: "not_found" }) : failure("not_found"));
    const business = scope ? scopedParams : args;
    const access = requesting ? accessRequest(business, peer, this.deps.deviceId) : undefined;
    if (requesting && !access) return refusal(failure("invalid_request"));
    const refocusing =
      scope &&
      access &&
      access.challengeId === undefined &&
      ("requestToken" in envelope || "grantToken" in envelope || "requestId" in envelope);
    if (refocusing) {
      const valid =
        "grantToken" in envelope
          ? typeof grantToken === "string" &&
            !("requestId" in envelope || "requestToken" in envelope)
          : isUuid(requestId) && typeof requestToken === "string";
      if (!valid || access.controller) return refusal(failure("invalid_request"));
    }
    const starting = access !== undefined && access.challengeId === undefined && !refocusing;

    // The slot enforces one active request. All operations look up the session in their namespace.
    let occupant = this.peerSlots.get(peer);
    if (!status && occupant?.phase && this.deps.now() >= occupant.expiresAt) {
      this.expire(occupant);
      occupant = this.peerSlots.get(peer);
    }
    const key = namespace(peer, scope);
    let session = status ? undefined : this.sessions.get(key);
    if (scope && status) {
      return {
        run: async () =>
          body?.byteLength || Object.keys(scopedParams).length
            ? failure("invalid_request")
            : this.scopedStatus(peer, scope, requestId, requestToken, grantToken),
        release() {},
      };
    }
    if (scope && !starting) {
      const credentials = session?.scoped;
      const requestMatches =
        requestId === session?.requestId && matchesToken(requestToken, credentials?.requestDigest);
      const grantMatches =
        (requestId === undefined || requestId === session?.requestId) &&
        this.hasGrant(session, grantToken);
      if (refocusing) {
        if (!session?.phase || session.stop || !(requestMatches || grantMatches)) {
          const outcome = this.retainedOutcome(key, requestId, requestToken, grantToken);
          return refusal(success(outcome ?? { status: "busy" }));
        }
      } else {
        const permitted = access?.challengeId
          ? requestMatches
          : grantMatches || (operation.urgent && requestMatches);
        if (!permitted) return refusal(failure("not_found"));
      }
    }

    if (
      starting &&
      occupant &&
      (occupant !== session || scope) &&
      occupant.stopped?.stop !== "stop_confirmed"
    )
      return refusal(success({ status: "busy" }));
    const queued = this.pendingRestarts.get(peer);
    if (starting && queued && (scope || queued.key !== key))
      return refusal(success({ status: "busy" }));
    // A stop may expire during audit. The pending launch still belongs to its target namespace.
    const restart: PendingRestart | undefined =
      starting && !body?.byteLength && (queued || occupant?.stop)
        ? (queued ?? { key, waiting: 0 })
        : undefined;
    if (restart) {
      restart.waiting++;
      this.pendingRestarts.set(peer, restart);
      session = undefined;
    } else if (
      (!occupant && starting && !body?.byteLength) ||
      (!session && operation.urgent && !scope)
    )
      session = this.reserve(peer, !!operation.urgent, scope);
    const gate =
      action === "computer.windows" || action === "computer.bind"
        ? this.refusal(session)
        : undefined;
    if (session) session.pending++;
    // Seal input in the same turn as the credential check, before approval or audit I/O can resume.
    if (operation.urgent && queued?.key === key) this.pendingRestarts.delete(peer);
    const stopping = operation.urgent
      ? operation.run(session, args, body !== undefined, peer)
      : undefined;
    const run = async (refusal?: ActionResponse) => {
      try {
        if (stopping) return await stopping;
        if (session?.bridge && this.deps.ensureHelper) {
          await this.ensureReady(this.deps.ensureHelper);
          this.check(session, access?.challengeId);
        }
        if (refusal) return { response: refusal, body: empty };
        if (body?.byteLength)
          return failure("invalid_request", "Computer Use takes no binary input.");
        if (requesting) this.checkRemoteOptOut();
        if (gate) return gate;
        if (restart) {
          if (!restart.session) {
            const current = this.peerSlots.get(peer);
            if (
              this.pendingRestarts.get(peer) !== restart ||
              (current && current.stopped?.stop !== "stop_confirmed")
            )
              throw new ComputerUseError("session_stopped");
            restart.session = this.reserve(peer, false, scope, current);
            if (restart.session) this.pendingRestarts.delete(peer);
          }
          session = restart.session;
          if (session) session.pending++;
        }
        if (session) this.check(session, access?.challengeId);
        const result = await operation.run(session, access ?? business, body !== undefined, peer);
        if (starting && session?.scoped && result.response.ok && isRecord(result.response.result)) {
          this.check(session);
          const { token, digest } = issueToken();
          session.scoped.requestDigest = digest;
          result.response.result.requestToken = token;
        }
        if (Buffer.byteLength(JSON.stringify(result.response)) > JSON_LIMIT)
          return failure("output_too_large");
        return result;
      } catch (cause) {
        if (refocusing && session && !session.phase) {
          const record = this.history.get(key)?.get(session.requestId);
          if (record) return success(record.outcome);
        }
        const code = errorCode(cause);
        if (
          session &&
          (code === "accessibility_permission_required" ||
            code === "screen_recording_permission_required")
        )
          this.invalidateSessionPermissions(session);
        if (session?.bridge && code === "session_stopped" && !session.stop)
          void this.cancel(session);
        if (
          session &&
          (code === "binding_not_found" || code === "binding_unavailable") &&
          isRecord(args) &&
          isUuid(args.binding)
        ) {
          this.releaseBinding(session, args.binding);
        }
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
    };
    return {
      run,
      release: () => {
        if (restart && --restart.waiting === 0 && this.pendingRestarts.get(peer) === restart)
          this.pendingRestarts.delete(peer);
        if (!session || --session.pending || session.phase || session.stop) return;
        this.remove(session);
      },
    };
  }

  disconnect(): void {
    this.connectionId = randomUUID();
    this.refreshing = undefined;
    this.pendingRestarts.clear();
    for (const session of this.sessions.values()) this.remove(session);
  }

  private reserve(
    peer: string,
    urgent: boolean,
    scope?: ConsentScope,
    previous?: Session,
  ): Session | undefined {
    const occupied = urgent
      ? this.peerSlots.size
      : [...this.peerSlots.values()].filter((s) => !s.stopped).length;
    if (occupied >= MAX_PEERS && !(urgent && this.peerSlots.has(peer))) return;
    const key = namespace(peer, scope);
    // A legacy stop controls system.info until its own timer expires or legacy access restarts.
    if (previous?.scoped && previous.key !== key) this.remove(previous);
    const replaced = this.sessions.get(key);
    if (replaced) this.remove(replaced);
    const session: Session = {
      peer,
      requestId: randomUUID(),
      key,
      scoped: scope && { scope },
      revision: 1,
      launch: new AbortController(),
      bindings: new Map(),
      pending: 0,
      working: false,
      expiresAt: Infinity,
    };
    this.sessions.set(session.key, session);
    if (!urgent || !this.peerSlots.has(peer)) this.peerSlots.set(peer, session);
    return session;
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
    // A forced repair runs after any live bridge's check and also serves later callers.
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

  private requireSession(session: Session | undefined): Session {
    if (!session || session.phase?.status !== "authorized")
      throw new ComputerUseError("consent_required");
    return session;
  }

  private check(session: Session, challengeId?: string): void {
    if (challengeId) {
      if (
        !session.handshake?.answer ||
        session.phase?.status !== "challenge_required" ||
        session.phase.challengeId !== challengeId ||
        session.stop ||
        this.sessions.get(session.key) !== session
      )
        throw new ComputerUseError("auth_failed");
      if (this.deps.now() >= session.expiresAt) {
        this.expire(session);
        throw new ComputerUseError("auth_failed");
      }
      return;
    }
    if (session.stop) throw new ComputerUseError("session_stopped");
    if (this.sessions.get(session.key) !== session) throw new ComputerUseError("connection_closed");
    if (this.deps.now() >= session.expiresAt) {
      this.expire(session);
      throw new ComputerUseError("binding_not_found");
    }
  }

  private async work<T>(session: Session, run: (bridge: Bridge) => Promise<T>): Promise<T> {
    this.check(session);
    const bridge = session.bridge;
    if (session.phase?.status !== "authorized" || !bridge || bridge.closed)
      throw new ComputerUseError("consent_required");
    if (session.working) throw new ComputerUseError("busy");
    session.working = true;
    try {
      return await run(bridge);
    } finally {
      session.working = false;
    }
  }

  private snapshot(session: Session) {
    const phase = session.phase!;
    const displayExpiresAt =
      phase.status === "pending_consent"
        ? session.expiresAt - CONSENT_REPLY_GRACE_MS
        : session.expiresAt;
    return {
      ...phase,
      ...(session.bridge?.verifiedOrigin && { verifiedOrigin: session.bridge.verifiedOrigin }),
      requestId: session.requestId,
      revision: session.revision,
      expiresInMs: Math.max(0, Math.ceil(displayExpiresAt - this.deps.now())),
    };
  }

  private hasGrant(session: Session | undefined, token: unknown) {
    const grant = session?.scoped?.grant;
    return (
      !!session &&
      !!grant &&
      this.deps.now() < session.expiresAt &&
      grant.instance === session.bridge?.instanceId &&
      matchesToken(token, grant.digest)
    );
  }

  private async scopedStatus(
    peer: string,
    scope: ConsentScope,
    requestId: unknown,
    requestToken: unknown,
    grantToken: unknown,
  ): Promise<BinaryActionResult> {
    const missing = () => success({ status: "not_found" });
    if (typeof requestId !== "string") return missing();
    const key = namespace(peer, scope);
    const active = this.sessions.get(key);
    const scoped = active?.scoped;
    if (active?.phase && active.requestId === requestId && scoped) {
      const redeem = matchesToken(requestToken, scoped.requestDigest);
      if (!redeem && !this.hasGrant(active, grantToken)) return missing();
      if (this.deps.now() >= active.expiresAt)
        return success(this.outcome(active, this.expiry(active)));
      const snapshot = this.snapshot(active);
      if (
        active.phase.status === "authorized" &&
        active.bridge &&
        !active.bridge.closed &&
        scoped.expiresAt !== undefined
      ) {
        if (redeem && !scoped.grant) {
          const bridge = active.bridge;
          const revision = active.phase.revision;
          // The long poll may still carry an older authorization. Check the helper
          // directly, then fence the reply against cancellation and a replaced bridge.
          const fresh = await bridge.accessStatus().catch(() => undefined);
          // A concurrent reader redeemed the grant. An ordinary status read now
          // returns the current snapshot or retained outcome without polling the helper.
          if (scoped.grant)
            return this.scopedStatus(peer, scope, requestId, requestToken, grantToken);
          if (
            !this.current(active) ||
            active.bridge !== bridge ||
            bridge.closed ||
            this.deps.now() >= active.expiresAt ||
            active.revision !== snapshot.revision ||
            fresh?.status !== "authorized" ||
            fresh.revision !== revision
          ) {
            if (this.current(active)) this.remove(active);
            return success(
              this.retainedOutcome(key, requestId, requestToken, grantToken) ?? {
                status: "not_found",
              },
            );
          }
          const { token, digest } = issueToken();
          scoped.grant = { digest, instance: active.bridge.instanceId };
          return success({ ...snapshot, expiresAt: scoped.expiresAt, grantToken: token });
        }
        return success({ ...snapshot, expiresAt: scoped.expiresAt });
      }
      return success(snapshot);
    }
    const outcome = this.retainedOutcome(key, requestId, requestToken, grantToken);
    return outcome ? success(outcome) : missing();
  }

  private retainedOutcome(
    key: string,
    requestId: unknown,
    requestToken: unknown,
    grantToken: unknown,
  ) {
    const records = this.history.get(key);
    if (!records) return;
    const candidates = typeof requestId === "string" ? [records.get(requestId)] : records.values();
    for (const record of candidates) {
      if (
        record &&
        (matchesToken(requestToken, record.requestDigest) ||
          (record.grant &&
            this.deps.now() < record.grant.deadline &&
            matchesToken(grantToken, record.grant.digest)))
      )
        return record.outcome;
    }
  }

  private refusal(session?: Session): BinaryActionResult | undefined {
    if (!session?.phase) return failure("consent_required");
    if (session.phase.status === "authorized") return;
    const { status, ...details } = this.snapshot(session);
    return { response: actionError(status, status, details), body: empty };
  }

  private deadline(session: Session, ms: number) {
    clearTimeout(session.timer);
    session.expiresAt = this.deps.now() + ms;
    session.timer = setTimeout(() => this.expire(session), ms).unref();
  }

  private expiry(session: Session): TerminalStatus {
    switch (session.phase?.status) {
      case "pending_consent":
        return "consent_expired";
      case "needs_system_permission":
        return "permissions_expired";
      default:
        return "cancelled";
    }
  }

  private expire(session: Session) {
    this.remove(session, this.expiry(session));
  }

  private challenge(
    session: Session,
    appPath: string,
    claim: ControllerClaim,
  ): Promise<BinaryActionResult> {
    return new Promise((resolve, reject) => {
      const handshake: NonNullable<Session["handshake"]> = { fail: reject };
      session.handshake = handshake;
      void this.start(session, appPath, {
        ...claim,
        sign: (payload, signal, challenge) => {
          this.check(session);
          signal.throwIfAborted();
          session.phase = {
            ...challenge,
            status: "challenge_required",
            challengeId: randomUUID(),
            hostPid: process.pid,
          };
          this.deadline(session, 60_000);
          return new Promise<Uint8Array>((send) => {
            handshake.answer = (value) => {
              const { signature } = requestParams("authorize", { signature: value });
              const bytes = Buffer.from(signature, "base64");
              const key = createPublicKey({
                format: "jwk",
                key: {
                  kty: "OKP",
                  crv: "Ed25519",
                  x: Buffer.from(claim.publicKey, "base64").toString("base64url"),
                },
              });
              // Report a bad signature before telling the peer that consent is pending.
              if (!verify(null, payload, key, bytes)) throw new ComputerUseError("auth_failed");
              send(bytes);
            };
            resolve(success(this.snapshot(session)));
          });
        },
      });
    });
  }

  private async start(
    session: Session,
    appPath: string,
    controller?: Parameters<typeof ComputerUseBridge.launch>[0]["controller"],
    ready?: { resolve(): void; reject(error: unknown): void },
  ) {
    try {
      session.appPath = appPath;
      this.invalidateSessionPermissions(session);
      const bridge = await this.deps.launch({
        appPath,
        ...(controller && { controller }),
        ...(session.scoped && { scope: session.scoped.scope, onScopedConsent: ready?.resolve }),
        signal: session.launch.signal,
        startupTimeoutMs: 8000,
        locale: this.deps.computerUseLocale?.(),
        consentMode: "session_only",
        includeAccess: true,
        consentTimeoutMs: this.deps.consentTtlMs + 15_000,
        consentDialogTimeoutMs: this.deps.consentTtlMs,
      });
      if (session.scoped && (!bridge.scopedConsent || bridge.authorization !== "session")) {
        bridge.close();
        throw new ComputerUseError("upgrade_required");
      }
      // Cancellation can win while LaunchServices or the consent handshake is outstanding.
      if (!this.current(session)) {
        bridge.close();
        ready?.reject(new ComputerUseError("session_stopped"));
        return;
      }
      ready?.resolve();
      session.bridge = bridge;
      bridge.onDisconnect((cause) => {
        // A host disconnect removes its sessions before closing their bridges.
        if (this.sessions.get(session.key) !== session) return;
        this.invalidateSessionPermissions(session);
        if (session.stop)
          this.finishStop(
            session,
            bridge,
            cause.code === "session_stopped" ? stopConfirmed : stopRequested,
          );
        else this.failed(session, cause);
      });
      bridge.onCancelRequested(() => {
        if (!this.current(session)) return;
        this.seal(session);
        session.stop = Promise.resolve(stopRequested);
      });
      let access = bridge.initialAccess;
      if (!access) throw new ComputerUseError("method_unavailable");
      if (bridge.authorization === "persistent") {
        if (readComputerUseOptIn().version === undefined) this.restoreOptIn();
        this.checkRemoteOptOut();
      } else if (!this.isOptedIn()) {
        try {
          this.recordOptIn("request_access");
        } catch {
          // The approved session can continue without an opt-in file.
        }
      }
      while (this.current(session)) {
        this.updateAccess(session, access);
        if (!this.current(session)) return;
        const next = await bridge.accessStatus(access.revision, {
          timeoutMs: Math.ceil(session.expiresAt - this.deps.now()) + 15_000,
          signal: session.launch.signal,
        });
        if (next.revision <= access.revision) throw new ComputerUseError("invalid_frame");
        access = next;
      }
    } catch (cause) {
      ready?.reject(cause);
      this.failed(session, cause);
    }
  }

  private current(session: Session) {
    return (
      this.sessions.get(session.key) === session &&
      !session.stop &&
      (!!session.phase || !!session.handshake)
    );
  }

  private updateAccess(session: Session, access: HelperAccess) {
    if (!this.current(session)) return;
    if (this.deps.now() >= session.expiresAt) {
      this.expire(session);
      return;
    }
    const previous = session.phase!;
    if ("revision" in previous && access.revision <= previous.revision) return;
    // A newer authorized revision can reach the host before the watch delivers the intervening downgrade.
    if (previous.status === "authorized") {
      if (session.scoped && !session.scoped.grant) {
        this.remove(session);
        this.invalidateSessionPermissions(session);
        return;
      }
      session.revokedBindings =
        access.status === "needs_system_permission" ? new Set(session.bindings.keys()) : undefined;
      session.bindings.clear();
      this.releaseWindows(session);
    } else if (access.status === "authorized") {
      session.revokedBindings = undefined;
    }
    session.phase = access;
    session.revision++;
    this.invalidateSessionPermissions(session);
    // Permission loss clears bindings but cannot extend a scoped lease already in progress.
    if (session.scoped?.expiresAt !== undefined) return;
    if (access.status === "authorized") {
      this.deadline(session, this.deps.sessionTtlMs);
      if (session.scoped) session.scoped.expiresAt = Date.now() + this.deps.sessionTtlMs;
    } else if (access.status !== previous.status) this.deadline(session, this.deps.permissionTtlMs);
  }

  private failed(session: Session, cause: unknown) {
    if (!this.current(session)) return;
    const code = errorCode(cause);
    if (!session.phase) {
      this.remove(session, "cancelled", code);
      return;
    }
    if (code === "session_stopped") {
      session.handshake = undefined;
      this.record(session, "cancelled");
      session.stop = Promise.resolve(stopConfirmed);
      session.stopped = stopConfirmed;
      session.bindings.clear();
      session.launch.abort();
      session.bridge?.close();
      this.releaseWindows(session);
      this.scheduleStopCleanup(session);
      return;
    }
    this.remove(
      session,
      code === "consent_denied" ||
        code === "consent_expired" ||
        (code === "permissions_expired" && session.phase?.status === "needs_system_permission")
        ? code
        : "cancelled",
      code === "cancelled" || code === "request_aborted" ? undefined : code,
    );
  }

  private async bind(session: Session, window: number): Promise<BinaryActionResult> {
    return this.work(session, async (bridge) => {
      if (this.windows.has(window)) throw new ComputerUseError("window_already_bound");
      if (session.bindings.size >= MAX_BINDINGS) throw new ComputerUseError("busy");
      this.windows.set(window, session);
      try {
        const result = await this.changeBinding(session, () => bridge.bind(window));
        this.check(session);
        if (this.windows.get(window) !== session) throw new ComputerUseError("binding_not_found");
        const id = randomUUID();
        session.bindings.set(id, {
          nativeId: result.binding,
          window,
          instance: bridge.instanceId,
          actions: new Map(),
        });
        return success({
          binding: id,
          window: result.window,
          bindingTTLms: Math.max(0, Math.floor(session.expiresAt - this.deps.now())),
        });
      } catch (cause) {
        if (!session.stop && this.windows.get(window) === session) this.windows.delete(window);
        throw cause;
      }
    });
  }

  private bound(session: Session | undefined, id: string) {
    const binding = session?.bindings.get(id);
    const bridge = session?.bridge;
    if (!session || !bridge || !binding || binding.instance !== bridge.instanceId)
      throw new ComputerUseError("binding_not_found");
    this.check(session);
    return { active: session, binding, bridge };
  }

  private async changeBinding<T>(session: Session, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (cause) {
      // A late bind or unbind can leave native state that the host cannot address.
      if (!session.stop && errorCode(cause) === "request_timeout") this.remove(session);
      throw cause;
    }
  }

  private cancel(session: Session | undefined): Promise<StopResult> {
    if (!session) return Promise.resolve(stopConfirmed);
    if (session.stopped) return Promise.resolve(session.stopped);
    if (session.stop) return session.stop;
    // A downgraded helper can still be draining input, even when it had no bindings to revoke.
    const needsConfirmation = session.phase?.status === "authorized" || !!session.revokedBindings;
    const bridge = session.bridge;
    this.seal(session);
    session.stop =
      bridge && needsConfirmation
        ? this.stopHelper(session, bridge)
        : Promise.resolve(stopConfirmed);
    if (!bridge || !needsConfirmation) {
      bridge?.close();
      session.stopped = stopConfirmed;
      session.launch.abort();
      this.releaseWindows(session);
      this.scheduleStopCleanup(session);
    }
    return session.stop;
  }

  private invalidateSessionPermissions(session: Session): void {
    if (session.appPath)
      this.permissionCache.invalidate(session.appPath, { retainResult: !!session.scoped });
  }

  private seal(session: Session): void {
    this.invalidateSessionPermissions(session);
    session.handshake?.fail(new ComputerUseError("session_stopped"));
    session.handshake = undefined;
    this.record(session, "cancelled");
    session.bindings.clear();
    session.revokedBindings?.clear();
    clearTimeout(session.timer);
    session.timer = undefined;
  }

  private scheduleStopCleanup(session: Session): void {
    clearTimeout(session.timer);
    session.timer = setTimeout(() => this.remove(session), this.deps.sessionTtlMs).unref();
  }

  private async stopHelper(session: Session, bridge: Bridge): Promise<StopResult> {
    try {
      const result = await bridge.cancel({ timeoutMs: STOP_TIMEOUT_MS });
      if (result.stop === "cancel_requested") void this.confirmStop(session, bridge, result);
      else this.finishStop(session, bridge, result);
      return result;
    } catch {
      this.finishStop(session, bridge, stopRequested);
      return stopRequested;
    }
  }

  private async confirmStop(
    session: Session,
    bridge: Bridge,
    requested: StopResult,
  ): Promise<void> {
    const signal = AbortSignal.any([AbortSignal.timeout(STOP_TIMEOUT_MS), session.launch.signal]);
    try {
      while (!signal.aborted) {
        await delay(50, undefined, { signal, ref: false });
        const status = await bridge.status({ signal });
        if (status.stop === "stop_confirmed") {
          this.finishStop(session, bridge, { stop: status.stop, reason: status.reason });
          return;
        }
      }
    } catch {}
    this.finishStop(session, bridge, requested);
  }

  private finishStop(session: Session, bridge: Bridge, result: StopResult): void {
    if (this.sessions.get(session.key) !== session || session.stopped?.stop === "stop_confirmed")
      return;
    session.stopped = result;
    bridge.close();
    if (result.stop === "stop_confirmed") {
      this.releaseWindows(session);
      this.scheduleStopCleanup(session);
    } else {
      this.watchHelperExit(session, bridge);
    }
  }

  private watchHelperExit(session: Session, bridge: Bridge): void {
    if (session.timer) return;
    session.timer = setTimeout(() => {
      session.timer = undefined;
      if (this.sessions.get(session.key) !== session || session.stopped?.stop === "stop_confirmed")
        return;
      if (bridge.helperPid > 0 && this.deps.isProcessAlive(bridge.helperPid))
        this.watchHelperExit(session, bridge);
      else this.finishStop(session, bridge, stopConfirmed);
    }, this.deps.stopPollMs).unref();
  }

  private releaseBinding(session: Session, id: string): void {
    const binding = session.bindings.get(id);
    if (!binding) return;
    session.bindings.delete(id);
    this.windows.delete(binding.window);
  }

  private releaseWindows(session: Session): void {
    for (const [window, owner] of this.windows) if (owner === session) this.windows.delete(window);
  }

  private outcome(session: Session, status: TerminalStatus): TerminalRecord {
    return {
      status,
      revision: session.revision + 1,
      requestId: session.requestId,
      ...(status === "permissions_expired" &&
        session.phase?.status === "needs_system_permission" && { missing: session.phase.missing }),
    };
  }

  private checkLaunchAdmission(session: Session): void {
    // Denial cooldowns (#3041) belong here for both the scope and its peer.
    const key = session.key;
    if (
      (this.history.get(key)?.size ?? 0) >= MAX_REQUESTS_PER_PEER ||
      (this.recentLaunches.get(session.peer) ?? 0) >= MAX_REQUESTS_PER_PEER
    )
      throw new ComputerUseError("busy");
  }

  private recordLaunch(peer: string): void {
    this.recentLaunches.set(peer, (this.recentLaunches.get(peer) ?? 0) + 1);
    setTimeout(() => {
      const remaining = this.recentLaunches.get(peer)! - 1;
      if (remaining) this.recentLaunches.set(peer, remaining);
      else this.recentLaunches.delete(peer);
    }, this.deps.terminalTtlMs).unref();
  }

  private record(session: Session, status: TerminalStatus, reason?: TerminalRecord["reason"]) {
    if (!session.phase) return;
    const record = this.outcome(
      session,
      this.deps.now() >= session.expiresAt ? this.expiry(session) : status,
    );
    session.revision = record.revision;
    if (reason && record.status === "cancelled") record.reason = reason;
    session.phase = undefined;
    const key = session.key;
    const records = this.history.get(key) ?? new Map<string, RetainedRequest>();
    this.history.set(key, records);
    records.set(record.requestId, {
      outcome: record,
      requestDigest: session.scoped?.requestDigest,
      grant: session.scoped?.grant && {
        digest: session.scoped.grant.digest,
        deadline: session.expiresAt,
      },
    });
    setTimeout(() => {
      records.delete(record.requestId);
      if (!records.size) this.history.delete(key);
    }, this.deps.terminalTtlMs).unref();
  }

  private remove(
    session: Session,
    outcome: TerminalStatus = "cancelled",
    reason?: TerminalRecord["reason"],
  ): void {
    if (this.sessions.get(session.key) !== session) return;
    session.handshake?.fail(new ComputerUseError(reason ?? "auth_failed"));
    session.handshake = undefined;
    this.record(session, outcome, reason);
    this.sessions.delete(session.key);
    if (this.peerSlots.get(session.peer) === session) {
      const legacy = this.sessions.get(namespace(session.peer));
      if (legacy) this.peerSlots.set(session.peer, legacy);
      else this.peerSlots.delete(session.peer);
    }
    clearTimeout(session.timer);
    session.bindings.clear();
    session.launch.abort();
    session.bridge?.close();
    this.releaseWindows(session);
  }
}

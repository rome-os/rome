import { AsyncLocalStorage } from "node:async_hooks";
import { isUuid } from "@rome-os/node-core";
import sharp from "sharp";
import type { createNodeDevicesService, DeviceRunResult } from "../../desktops/node-devices.js";
import type { InstanceIdentity } from "../../instance/instance-identity.js";

// Keep inline screenshots under Anthropic's 2000px multi-image and 5MB base64 limits.
const INLINE_PNG_MAX_EDGE = 1568;
const INLINE_PNG_MAX_BYTES = 3_750_000;
const PNG_IHDR = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function pngDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.byteLength < 24) return;
  for (let i = 0; i < PNG_IHDR.length; i++) if (bytes[i] !== PNG_IHDR[i]) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

function exceedsInlineLimit(bytes: Uint8Array, screenshot: unknown): boolean {
  if (bytes.byteLength > INLINE_PNG_MAX_BYTES) return true;
  const header = pngDimensions(bytes);
  if (header && (header.width > INLINE_PNG_MAX_EDGE || header.height > INLINE_PNG_MAX_EDGE))
    return true;
  if (screenshot && typeof screenshot === "object") {
    const { width, height } = screenshot as { width?: unknown; height?: unknown };
    if (
      (typeof width === "number" && width > INLINE_PNG_MAX_EDGE) ||
      (typeof height === "number" && height > INLINE_PNG_MAX_EDGE)
    )
      return true;
  }
  return false;
}

async function fitInlinePng(
  bytes: Uint8Array,
  screenshot: unknown,
): Promise<
  | { png: Uint8Array; resized?: { width: number; height: number; bytes: number } }
  | { omitted: string }
> {
  if (!exceedsInlineLimit(bytes, screenshot)) return { png: bytes };
  const resize = () =>
    sharp(bytes).resize({
      width: INLINE_PNG_MAX_EDGE,
      height: INLINE_PNG_MAX_EDGE,
      fit: "inside",
      withoutEnlargement: true,
    });
  for (const options of [{ compressionLevel: 9 }, { compressionLevel: 9, palette: true }]) {
    try {
      const candidate = new Uint8Array(await resize().png(options).toBuffer());
      const dims = pngDimensions(candidate);
      if (
        candidate.byteLength <= INLINE_PNG_MAX_BYTES &&
        dims &&
        dims.width <= INLINE_PNG_MAX_EDGE &&
        dims.height <= INLINE_PNG_MAX_EDGE
      )
        return {
          png: candidate,
          resized: { width: dims.width, height: dims.height, bytes: candidate.byteLength },
        };
    } catch {
      break;
    }
  }
  return {
    omitted: "The screenshot exceeded the inline model image limit and was omitted.",
  };
}

export const computerOperations = [
  "request_access",
  "status",
  "windows",
  "bind",
  "observe",
  "act",
  "unbind",
  "cancel",
] as const;
type Operation = (typeof computerOperations)[number];
type Fields = Record<string, unknown>;
type Result = Record<string, unknown>;
type Chat = {
  id: string;
  chatId: number | null;
  type: string;
  ownerKey?: string | null;
  name: string | null;
};
type Binding = { chat: Chat; version: number };
type Scope = { scopeId: string; chatName?: string; instanceId?: string; instanceName?: string };
interface Turn {
  readonly sessionId: string;
  readonly isSubagent: boolean;
  turnId(): string | undefined;
  actor(): { kind: string } | undefined;
  source?(): { kind: "user" } | { kind: "system"; routineId?: string } | undefined;
  live?(): boolean;
  threadContext(): { channel?: string; threadId?: string } | undefined;
}
export const computerUseTurn = new AsyncLocalStorage<Turn>();
type Ref = { deviceId: string; scopeId?: string; requestId: string };
type Reader = { session?: { id: string; version: number }; live: () => boolean };

interface Held {
  connectionId: string;
  chat: string;
  bindingVersion: number;
  sessionId: string;
  scope: Scope;
  requestToken: string;
  grantToken?: string;
  routines: Set<string>;
  reading?: { result: Promise<Result>; readers: Set<Reader> };
  expiry: NodeJS.Timeout;
}

interface BrokerDeps {
  inlinePng(png: Uint8Array): object;
  bindingOfSession(sessionId: string): Binding | null;
  exclusiveDashboard(): boolean;
  ownsChat(chat: Chat): boolean;
  canControl(actor: ReturnType<Turn["actor"]>): boolean;
  identity(): Promise<Pick<InstanceIdentity, "instanceId" | "hostedSlug"> | undefined>;
  devices: Pick<ReturnType<typeof createNodeDevicesService>, "runAction" | "observeScreenshot">;
}

function key(ref: Ref) {
  return JSON.stringify([ref.deviceId, ref.scopeId, ref.requestId]);
}

function matchesBinding(
  binding: Binding | null,
  id: string,
  scopeId: string,
  version: number,
): binding is Binding {
  return (
    binding?.version === version &&
    binding.chat.id === id &&
    `chat:${binding.chat.chatId}` === scopeId
  );
}

function scopedConnection(info: DeviceRunResult): string | undefined {
  if (!info.ok) return;
  const fields = info.result as Fields | null;
  if (fields?.computerUseScopeVersion !== 1 || !Array.isArray(fields.capabilities)) return;
  const id = fields.capabilities.find((c) => c?.id === "computer_use")?.connectionId;
  return isUuid(id) ? id : undefined;
}

function isToken(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

function invalidResponse() {
  return { status: "invalid_response", reason: "The Mac returned an invalid response." };
}

function ended(requestId?: string) {
  return {
    status: "not_found",
    requestId,
    reason: "This request has ended. Ask the guardian to request access again in this chat.",
  };
}

function label(value: string) {
  return new TextDecoder().decode(Buffer.from(value).subarray(0, 256), { stream: true });
}

function scrubValue(value: unknown, secrets: string[]): unknown {
  if (typeof value === "string") {
    return secrets.reduce((text, secret) => text.replaceAll(secret, "[redacted]"), value);
  }
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, secrets));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([k]) =>
            k !== "requestToken" && k !== "grantToken" && !secrets.some((s) => k.includes(s)),
        )
        .map(([k, v]) => [k, scrubValue(v, secrets)]),
    );
  return value;
}

// Host results can include nested AX data. Keep the credential envelope and
// its values out of every result that leaves the broker.
function publicResult(response: DeviceRunResult, secrets: string[]): Result {
  if (!response.ok) {
    const code =
      /^[a-z_]+$/.test(response.code) && !secrets.some((s) => response.code.includes(s))
        ? response.code
        : "device_error";
    const message =
      code === "busy"
        ? "This Mac is serving another request."
        : response.message
          ? String(scrubValue(response.message, secrets))
          : "The Mac could not complete this operation.";
    const details =
      response.details && typeof response.details === "object"
        ? scrubValue(response.details, secrets)
        : undefined;
    return {
      status: code,
      reason: message,
      message,
      ...(details !== undefined ? { details } : {}),
    };
  }
  if (!response.result || typeof response.result !== "object" || Array.isArray(response.result))
    return invalidResponse();
  const envelope = response.result as Fields;
  secrets = [
    ...new Set(
      [...secrets, envelope.requestToken, envelope.grantToken].filter(
        (s): s is string => typeof s === "string" && s.length > 0,
      ),
    ),
  ];
  return scrubValue(response.result, secrets) as Result;
}

export class ComputerUseBroker {
  private readonly requests = new Map<string, Held>();
  constructor(private readonly deps: BrokerDeps) {}

  private exclusive(chat: Chat | null): chat is Chat & { chatId: number } {
    // Dashboard reads by id also reach a Concierge chat hidden from a member's list.
    return (
      !!chat &&
      chat.type === "webchat" &&
      chat.chatId !== null &&
      Number.isSafeInteger(chat.chatId) &&
      chat.chatId > 0 &&
      this.deps.ownsChat(chat) &&
      this.deps.exclusiveDashboard()
    );
  }

  private admit(turn?: Turn) {
    const turnId = turn?.turnId();
    const source = turn?.source?.();
    const live = () => {
      const current = turn?.source?.();
      return (
        !!turnId &&
        turn?.turnId() === turnId &&
        turn.live?.() === true &&
        !turn.isSubagent &&
        this.deps.canControl(turn.actor()) &&
        !!source &&
        current?.kind === source.kind &&
        (source.kind === "user" ||
          (current.kind === "system" &&
            !!source.routineId &&
            current.routineId === source.routineId)) &&
        this.deps.exclusiveDashboard()
      );
    };
    if (!turn || !live()) return;
    const binding = this.deps.bindingOfSession(turn.sessionId);
    const chat = binding?.chat ?? null;
    for (const [id, held] of this.requests) {
      if (
        held.sessionId === turn.sessionId &&
        !matchesBinding(binding, held.chat, held.scope.scopeId, held.bindingVersion)
      )
        this.forget(id, held);
    }
    const thread = turn.threadContext();
    if (
      !live() ||
      !binding ||
      !this.exclusive(chat) ||
      thread?.channel !== "webchat" ||
      thread.threadId !== chat.id
    )
      return;
    return {
      chat,
      bindingVersion: binding.version,
      sessionId: turn.sessionId,
      scopeId: `chat:${chat.chatId}`,
      live,
      routine: source?.kind === "system" ? source.routineId : undefined,
    };
  }

  async execute(
    turn: Turn | undefined,
    deviceId: string,
    operation: Operation,
    requestId?: string,
    args: Fields = {},
  ): Promise<Result> {
    const admitted = this.admit(turn);
    if (!admitted)
      return {
        status: "forbidden",
        reason: "Computer Use requires the guardian in a live, guardian-exclusive dashboard chat.",
      };
    const { chat, bindingVersion, sessionId, scopeId, live, routine } = admitted;
    if (!isUuid(deviceId) || (requestId !== undefined && !isUuid(requestId)))
      return { status: "invalid_request", reason: "The device and request IDs must be UUIDs." };
    if (
      ["connectionId", "scope", "requestId", "requestToken", "grantToken"].some((field) =>
        Object.hasOwn(args, field),
      )
    ) {
      return {
        status: "invalid_request",
        reason: "Use the requestId returned by this tool. Core supplies the scope and credentials.",
      };
    }
    if (["request_access", "status", "cancel"].includes(operation) && Object.keys(args).length)
      return { status: "invalid_request", reason: "This operation takes no window arguments." };
    if (!requestId && operation === "request_access") {
      if (routine)
        return {
          status: "forbidden",
          reason: "A deferred turn can only continue its original request.",
        };
      const info = await this.deps.devices.runAction(deviceId, "system.info", {});
      if (!info.ok) return publicResult(info, []);
      const connectionId = scopedConnection(info);
      if (!connectionId)
        return {
          status: "upgrade_required",
          reason: "Update the Mac host to use chat-scoped Computer Use.",
        };
      const identity = await this.deps.identity();
      if (!identity)
        return {
          status: "identity_unavailable",
          reason: "Rome could not verify its instance ID. Try again when Rome Cloud is available.",
        };
      const scope: Scope = {
        scopeId,
        ...(chat.name && { chatName: label(chat.name) }),
        instanceId: label(identity.instanceId),
        ...(identity.hostedSlug && { instanceName: label(identity.hostedSlug) }),
      };
      const stillBound = () => {
        const current = this.deps.bindingOfSession(sessionId);
        return (
          matchesBinding(current, chat.id, scopeId, bindingVersion) &&
          this.exclusive(current.chat) &&
          live()
        );
      };
      if (!stillBound())
        return { status: "forbidden", reason: "This turn can no longer request access." };
      const response = await this.deps.devices.runAction(
        deviceId,
        "computer.scoped.request_access",
        {
          scope,
          connectionId,
        },
      );
      if (!stillBound())
        return { status: "forbidden", reason: "This turn can no longer request access." };
      const raw = response.ok ? (response.result as Fields) : undefined;
      if (raw?.status === "busy")
        return {
          status: "busy",
          reason: "This Mac already has an active request. Wait for it to end.",
        };
      const token = raw?.requestToken;
      if (
        isToken(token) &&
        isUuid(raw?.requestId) &&
        raw.grantToken === undefined &&
        (raw.deviceId === undefined || raw.deviceId === deviceId) &&
        (raw.scopeId === undefined || raw.scopeId === scopeId)
      ) {
        const ref = { deviceId, scopeId, requestId: raw.requestId };
        const id = key(ref);
        // Cover the pending, permission and authorized leases without retaining the tokens in the timer.
        const expiry = setTimeout(() => {
          if (this.requests.get(id)?.expiry === expiry) this.requests.delete(id);
        }, 30 * 60_000).unref();
        this.requests.set(id, {
          connectionId,
          scope,
          chat: chat.id,
          sessionId,
          bindingVersion,
          requestToken: token,
          routines: new Set(),
          expiry,
        });
        return { ...publicResult(response, [token]), ...ref };
      }
      return response.ok ? invalidResponse() : publicResult(response, []);
    }
    if (!requestId)
      return {
        status: "invalid_request",
        reason: "Pass the requestId returned by request_access.",
      };
    const ref = { deviceId, scopeId, requestId };
    const held = this.requests.get(key(ref));
    if (
      !held ||
      held.chat !== chat.id ||
      (routine && !held.routines.has(routine)) ||
      !this.bound(ref, held)
    )
      return ended(requestId);
    const reader = {
      session: { id: sessionId, version: bindingVersion },
      live: () => live() && (!routine || held.routines.has(routine)),
    };
    if (operation === "status") return this.read(ref, held, reader);
    if (operation === "cancel" || operation === "request_access")
      return this.call(ref, held, operation, {}, [reader]);
    if (!held.grantToken) {
      const status = await this.read(ref, held, reader);
      if (!held.grantToken || status.status !== "authorized") return status;
    }
    return this.call(ref, held, operation, args, [reader]);
  }

  private forget(id: string, held: Held): void {
    clearTimeout(held.expiry);
    this.requests.delete(id);
  }

  private async call(
    ref: Ref,
    held: Held,
    operation: Operation,
    args: Fields,
    readers: Iterable<Reader>,
  ): Promise<Result> {
    const id = key(ref);
    if (!this.eligible(ref, held, readers)) return ended(ref.requestId);
    const redeeming = operation === "status" && !held.grantToken;
    const request = {
      ...args,
      connectionId: held.connectionId,
      scope: held.scope,
      ...(operation === "status" || operation === "cancel" || operation === "request_access"
        ? { requestId: ref.requestId, requestToken: held.requestToken }
        : { grantToken: held.grantToken }),
    };
    const response = await (operation === "observe" && args.screenshot === true
      ? this.deps.devices.observeScreenshot(ref.deviceId, request)
      : this.deps.devices.runAction(ref.deviceId, `computer.scoped.${operation}`, request)
    ).catch(
      (): DeviceRunResult => ({
        ok: false,
        code: "unavailable",
        message: "The Mac could not complete this operation.",
      }),
    );
    const eligible = this.eligible(ref, held, readers);
    if (this.requests.get(id) !== held) return ended(ref.requestId);
    if (!eligible) {
      if (redeeming) this.forget(id, held);
      return ended(ref.requestId);
    }
    if (
      !response.ok &&
      ["connection_replaced", "unsupported_action", "target_unavailable"].includes(response.code)
    ) {
      this.forget(id, held);
      return ended(ref.requestId);
    }
    const raw = response.ok ? (response.result as Fields) : undefined;
    if (
      operation === "status" &&
      raw?.status !== "not_found" &&
      response.ok &&
      raw?.requestId !== ref.requestId
    )
      return invalidResponse();
    if (operation === "status" && raw?.grantToken !== undefined) {
      if (raw.status !== "authorized" || !isToken(raw.grantToken)) {
        this.forget(id, held);
        return invalidResponse();
      }
      held.grantToken = raw.grantToken;
    }
    const result = publicResult(
      response,
      [held.requestToken, held.grantToken].filter((s): s is string => !!s),
    );
    if (operation === "status" && result.status === "authorized" && !held.grantToken) {
      return {
        ...ended(ref.requestId),
        reason:
          "The Mac approval could not be recovered. Cancel this request, then request access again.",
      };
    }
    if (result.status === "not_found") return ended(ref.requestId);
    const attached =
      response.ok && response.png?.length
        ? await fitInlinePng(response.png, result.screenshot)
        : undefined;
    if (attached && !this.eligible(ref, held, readers)) return ended(ref.requestId);
    const screenshot =
      attached &&
      "resized" in attached &&
      attached.resized &&
      result.screenshot &&
      typeof result.screenshot === "object"
        ? { ...(result.screenshot as Fields), ...attached.resized }
        : result.screenshot;
    return {
      ...result,
      ...(screenshot !== undefined ? { screenshot } : {}),
      ...ref,
      ...(attached && "png" in attached ? this.deps.inlinePng(attached.png) : {}),
      ...(attached && "omitted" in attached ? { screenshotOmitted: attached.omitted } : {}),
    };
  }

  // A watch, card and tool may poll together. Only the first authorized reply carries the grant.
  private async read(ref: Ref, held: Held, reader: Reader) {
    if (held.reading) {
      held.reading.readers.add(reader);
    } else {
      const readers = new Set([reader]);
      const result = this.call(ref, held, "status", {}, readers).finally(() => {
        held.reading = undefined;
      });
      held.reading = { result, readers };
    }
    const result = await held.reading.result;
    return this.eligible(ref, held, [reader]) ? result : ended(ref.requestId);
  }

  async prepareWait(turn: Turn, ref: Ref) {
    const admitted = this.admit(turn);
    const held = this.requests.get(key(ref));
    if (
      !held ||
      !admitted ||
      held.chat !== admitted.chat.id ||
      admitted.scopeId !== ref.scopeId ||
      (admitted.routine && !held.routines.has(admitted.routine))
    )
      throw new Error("Only this chat's live Computer Use request can be deferred.");
    return (routineId: string) => {
      if (
        admitted.live() &&
        this.bound(ref, held) &&
        (!admitted.routine || held.routines.has(admitted.routine))
      )
        held.routines.add(routineId);
    };
  }

  revokeWait(routineId: string): void {
    for (const held of this.requests.values()) held.routines.delete(routineId);
  }

  ownsWait(routineId: string, chatId: unknown, ref: Ref) {
    return typeof chatId === "string" && this.cardEligible(chatId, ref, routineId);
  }

  cardEligible(chatId: string, ref: Ref, routineId?: string): boolean {
    const held = this.requests.get(key(ref));
    return (
      !!held &&
      held.chat === chatId &&
      (routineId === undefined || held.routines.has(routineId)) &&
      this.bound(ref, held)
    );
  }

  private bound(ref: Ref, held: Held, sessionId = held.sessionId, version = held.bindingVersion) {
    const id = key(ref);
    if (this.requests.get(id) !== held) return false;
    const binding = this.deps.bindingOfSession(sessionId);
    if (!matchesBinding(binding, held.chat, held.scope.scopeId, version)) {
      this.forget(id, held);
      return false;
    }
    return this.exclusive(binding.chat);
  }

  private eligible(ref: Ref, held: Held, readers: Iterable<Reader>) {
    const callers = [...readers];
    return (
      this.bound(ref, held) &&
      callers.every(
        ({ session }) =>
          !session ||
          session.id === held.sessionId ||
          this.bound(ref, held, session.id, session.version),
      ) &&
      callers.some((reader) => reader.live())
    );
  }

  async status(ref: Ref, isActive: () => boolean = () => true): Promise<DeviceRunResult> {
    const held = this.requests.get(key(ref));
    const reader = { live: isActive };
    if (!held || !this.eligible(ref, held, [reader]))
      return { ok: true, result: ended(ref.requestId) };
    const result = await this.read(ref, held, reader);
    if (
      ![
        "authorized",
        "pending_consent",
        "needs_system_permission",
        "consent_denied",
        "consent_expired",
        "permissions_expired",
        "cancelled",
        "not_found",
      ].includes(String(result.status))
    )
      return { ok: false, code: "unavailable", message: "Could not read this Mac's status." };
    return { ok: true, result };
  }

  async cancel(chatId: string, ref: Ref): Promise<DeviceRunResult> {
    const held = this.requests.get(key(ref));
    const readers = [{ live: () => this.deps.exclusiveDashboard() }];
    if (!held || held.chat !== chatId || !this.eligible(ref, held, readers))
      return { ok: true, result: ended(ref.requestId) };
    const result = await this.call(ref, held, "cancel", {}, readers);
    return result.status && result.status !== "not_found"
      ? { ok: false, code: "cancel_failed", message: "The Mac did not confirm cancellation." }
      : { ok: true, result };
  }
}

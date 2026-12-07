import { AsyncLocalStorage } from "node:async_hooks";
import {
  COMPUTER_USE_PROTOCOL,
  type ComputerUseCapability,
  isCapability,
  isUuid,
  type Lease,
  stopMarkOf,
} from "@rome-os/node-core";
import sharp from "sharp";
import type { createNodeDevicesService, DeviceRunResult } from "../../desktops/node-devices.js";
import { computerUseCapabilityOf, type StopMarks } from "./computer-use-marks.js";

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
  "windows",
  "bind",
  "unbind",
  "observe",
  "act",
  "release",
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
interface Turn {
  readonly sessionId: string;
  readonly isSubagent: boolean;
  turnId(): string | undefined;
  actor(): { kind: string } | undefined;
  source?(): { kind: "user" | "system" } | undefined;
  live?(): boolean;
  /** The newest message the running turn has taken in, steered or queued. */
  newestInput?(): string | undefined;
  threadContext(): { channel?: string; threadId?: string } | undefined;
}
export const computerUseTurn = new AsyncLocalStorage<Turn>();

interface BrokerDeps {
  inlinePng(png: Uint8Array): object;
  chatOfSession(sessionId: string): Chat | null;
  exclusiveDashboard(): boolean;
  ownsChat(chat: Chat): boolean;
  canControl(actor: ReturnType<Turn["actor"]>): boolean;
  /** This instance's public https origin, which the helper blocks in browsers. */
  origin(): string | undefined;
  marks: StopMarks;
  /** Starts following a Mac's stop mark at once, for a Mac Core reached before its watcher did. */
  follow?(deviceId: string): void;
  devices: Pick<ReturnType<typeof createNodeDevicesService>, "runAction" | "observeScreenshot">;
}

const forbidden = {
  status: "forbidden",
  reason: "Computer Use requires the guardian in a live, guardian-exclusive dashboard chat.",
};

// A message that reached Core before Core held this Mac's stop mark carries none, and the helper
// would refuse it as restarted. Core answers it without the helper, in the same place of the
// refusal order, and names what happened.
const unstamped = {
  status: "restarted",
  reason:
    "This message reached Rome before Rome heard from this Mac. Ask the guardian to send a new message.",
};

function invalidResponse() {
  return { status: "invalid_response", reason: "The Mac returned an invalid response." };
}

function isObject(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// A Mac whose device switch is off runs the limited host, which says so in `system.info` and
// answers every other action with `computer_use_off`.
const switchOff = {
  status: "switch_off",
  reason:
    'Computer use is off for this Mac. Ask the guardian to turn on "Computer use" for this Mac in the Rome Mac app\'s settings, or "Allow remote execution" in the rome-node Web UI when rome-node connects it.',
};

/** The refusal or failure as the agent reads it: the host's code, its message and details. */
function refusal(response: Extract<DeviceRunResult, { ok: false }>): Result {
  if (response.code === "computer_use_off") return switchOff;
  const status = /^[a-z_]+$/.test(response.code) ? response.code : "device_error";
  const reason = response.message || "The Mac could not complete this operation.";
  const { stopMark: _mark, ...details } = isObject(response.details) ? response.details : {};
  return { ...details, status, reason };
}

/** Why Core does not forward to this host, or undefined when it speaks this protocol. */
function protocolRefusal(capability: unknown): Result | undefined {
  if (capability === undefined)
    return { status: "unsupported", reason: "This device does not offer Computer Use." };
  if (isCapability(capability) && capability.protocol === COMPUTER_USE_PROTOCOL) return;
  const newer =
    isObject(capability) &&
    typeof capability.protocol === "number" &&
    capability.protocol > COMPUTER_USE_PROTOCOL;
  return {
    status: "upgrade_required",
    reason: newer
      ? "This Mac speaks a newer Computer Use protocol than this Rome. Update Rome."
      : "This Mac speaks an older Computer Use protocol. Update the Rome app or rome-node on the Mac, whichever connects it.",
  };
}

export class ComputerUseBroker {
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

  /** The chat a live guardian turn in a guardian-exclusive dashboard chat runs in, or undefined. */
  private admit(turn?: Turn) {
    const turnId = turn?.turnId();
    if (!turn || !turnId) return;
    const chatId = this.deps.chatOfSession(turn.sessionId)?.id;
    const live = () => {
      const chat = this.deps.chatOfSession(turn.sessionId);
      const thread = turn.threadContext();
      return (
        turn.turnId() === turnId &&
        turn.live?.() === true &&
        !turn.isSubagent &&
        turn.source?.()?.kind === "user" &&
        this.deps.canControl(turn.actor()) &&
        this.exclusive(chat) &&
        chat.id === chatId &&
        thread?.channel === "webchat" &&
        thread.threadId === chat.id
      );
    };
    if (!chatId || !live()) return;
    return { chatId, turnId, live };
  }

  async execute(
    turn: Turn | undefined,
    deviceId: string,
    operation: Operation,
    args: Fields = {},
  ): Promise<Result> {
    const admitted = this.admit(turn);
    if (!admitted) return forbidden;
    if (!isUuid(deviceId))
      return { status: "invalid_request", reason: "The device ID must be a UUID." };
    if (Object.hasOwn(args, "lease") || Object.hasOwn(args, "protocol"))
      return { status: "invalid_request", reason: "Core supplies the lease and the protocol." };
    if (operation === "release" && Object.keys(args).length)
      return { status: "invalid_request", reason: "release takes no arguments." };
    const message = turn?.newestInput?.();
    if (!message) return forbidden;

    const { devices, marks } = this.deps;
    const info = await devices.runAction(deviceId, "system.info", {});
    if (!info.ok) return refusal(info);
    if (isObject(info.result) && info.result.computerUse === false) return switchOff;
    const capability = computerUseCapabilityOf(info);
    const refused = protocolRefusal(capability);
    if (refused) return refused;
    marks.hold(deviceId, (capability as ComputerUseCapability).stopMark);
    if (!admitted.live()) return forbidden;
    const mark = marks.stampOf(message, deviceId);
    // A release needs no mark: the helper ends the chat's own lease whatever its mark.
    if (!mark && operation !== "release") {
      this.deps.follow?.(deviceId);
      return unstamped;
    }

    const origin = this.deps.origin();
    const lease: Lease = {
      chat: admitted.chatId,
      turn: admitted.turnId,
      message,
      mark,
      ...(origin?.startsWith("https://") && { origin }),
    };
    const request = { ...args, protocol: COMPUTER_USE_PROTOCOL, lease };
    const response = await (operation === "observe" && args.screenshot === true
      ? devices.observeScreenshot(deviceId, request)
      : devices.runAction(deviceId, `computer.${operation}`, request)
    ).catch(
      (): DeviceRunResult => ({
        ok: false,
        code: "unavailable",
        message: "The Mac could not complete this operation.",
      }),
    );
    marks.hold(deviceId, stopMarkOf(response.ok ? response.result : response.details));
    if (!admitted.live()) return forbidden;
    if (!response.ok) return refusal(response);
    if (!isObject(response.result)) return invalidResponse();

    const { stopMark: _mark, ...result } = response.result;
    const attached = response.png?.length
      ? await fitInlinePng(response.png, result.screenshot)
      : undefined;
    if (attached && !admitted.live()) return forbidden;
    const screenshot =
      attached && "resized" in attached && attached.resized && isObject(result.screenshot)
        ? { ...result.screenshot, ...attached.resized }
        : result.screenshot;
    return {
      ...result,
      status: "active",
      ...(screenshot !== undefined ? { screenshot } : {}),
      ...(attached && "png" in attached ? this.deps.inlinePng(attached.png) : {}),
      ...(attached && "omitted" in attached ? { screenshotOmitted: attached.omitted } : {}),
    };
  }
}

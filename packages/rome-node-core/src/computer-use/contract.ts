/**
 * The messages Core and a Mac host exchange for Computer Use. Both sides check them with these
 * validators, and `fixtures/core-host.json` holds examples that both sides' tests read, so a field
 * removed on one side fails the other's tests too.
 */

/** The Computer Use protocol that Core, the host and the helper speak. */
export const COMPUTER_USE_PROTOCOL = 2;

export const computerUseActions = [
  "computer.windows",
  "computer.bind",
  "computer.unbind",
  "computer.observe",
  "computer.act",
  "computer.release",
  "computer.watch",
] as const;
export type ComputerUseAction = (typeof computerUseActions)[number];

/** The actions that carry a lease, which are every action except `computer.watch`. */
export const leaseActions = computerUseActions.filter(
  (action): action is Exclude<ComputerUseAction, "computer.watch"> => action !== "computer.watch",
);

/**
 * Why a call was refused, in the order Core reports them. `switch_off` is the device switch: a Mac
 * with it off runs the limited host, which answers `computer_use_off`, and Core reports that as
 * `switch_off`. The helper makes every other refusal.
 */
export const refusalOrder = [
  "not_admitted",
  "switch_off",
  "stopped",
  "restarted",
  "needs_system_permission",
  "blocked_app",
  "capped",
  "busy",
] as const;
export type Refusal = (typeof refusalOrder)[number];

/** The refusals the helper makes, in the order it checks them. */
export const helperRefusalOrder = refusalOrder.filter((refusal) => refusal !== "switch_off");

export const leaseEndReasons = [
  "session_expired",
  "released",
  "stopped",
  "permission_lost",
  "sleep",
  "disconnected",
  "not_admitted",
] as const;
export type LeaseEndReason = (typeof leaseEndReasons)[number];

export const capabilityStates = ["off", "needs_permission", "on"] as const;
export type CapabilityState = (typeof capabilityStates)[number];

/**
 * Who is asking, sent with every window call. `message` is the newest guardian message the turn has
 * taken in, and `mark` the stop mark Core stamped on it. `origin` is the calling instance's origin,
 * which the helper adds to its blocked pages.
 */
export interface Lease {
  chat: string;
  turn: string;
  message: string;
  mark: string;
  origin?: string;
}

export interface ComputerUseCapability {
  id: "computer_use";
  prefix: "computer";
  title: string;
  personal: true;
  protocol: number;
  state: CapabilityState;
  stopMark?: string;
  actions: string[];
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Printable ASCII, at most 128 bytes. Empty is allowed only where `empty` says so. */
function isLeaseField(value: unknown, empty = false): value is string {
  return (
    typeof value === "string" &&
    value.length <= 128 &&
    (empty || value.length > 0) &&
    /^[!-~]*$/.test(value)
  );
}

function isOrigin(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 256) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value;
  } catch {
    return false;
  }
}

export function isStopMark(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{22}$/.test(value);
}

export function isLease(value: unknown): value is Lease {
  if (!isObject(value)) return false;
  return (
    Object.keys(value).every((key) =>
      ["chat", "turn", "message", "mark", "origin"].includes(key),
    ) &&
    isLeaseField(value.chat) &&
    isLeaseField(value.turn) &&
    isLeaseField(value.message) &&
    isLeaseField(value.mark, true) &&
    (value.origin === undefined || isOrigin(value.origin))
  );
}

export function isComputerUseAction(value: unknown): value is ComputerUseAction {
  return (computerUseActions as readonly unknown[]).includes(value);
}

/**
 * Whether a call speaks this protocol: a known action whose args name protocol 2 and, for a window
 * action, carry a valid lease. A host answers anything else with `upgrade_required`.
 */
export function speaksProtocol(action: string, args: unknown): boolean {
  if (!isComputerUseAction(action) || !isObject(args)) return false;
  if (args.protocol !== COMPUTER_USE_PROTOCOL) return false;
  if (action === "computer.watch") return args.after === undefined || isStopMark(args.after);
  return isLease(args.lease);
}

export function isCapability(value: unknown): value is ComputerUseCapability {
  return (
    isObject(value) &&
    value.id === "computer_use" &&
    value.prefix === "computer" &&
    typeof value.title === "string" &&
    value.personal === true &&
    typeof value.protocol === "number" &&
    Number.isInteger(value.protocol) &&
    (capabilityStates as readonly unknown[]).includes(value.state) &&
    (value.stopMark === undefined || isStopMark(value.stopMark)) &&
    Array.isArray(value.actions) &&
    value.actions.every((action) => typeof action === "string")
  );
}

/** Reads the stop mark a host attached to a result or to a failure's details. */
export function stopMarkOf(value: unknown): string | undefined {
  return isObject(value) && isStopMark(value.stopMark) ? value.stopMark : undefined;
}

export function isRefusal(value: unknown): value is Refusal {
  return (refusalOrder as readonly unknown[]).includes(value);
}

export function isLeaseEndReason(value: unknown): value is LeaseEndReason {
  return (leaseEndReasons as readonly unknown[]).includes(value);
}

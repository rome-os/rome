// The names that ran something on a device before each of its tools had an
// action of its own. A saved routine keeps none of them.

/** A call of the device's own tool. */
export interface DeviceCall {
  actionName: string;
  /** The device's id. */
  account?: string;
  args: Record<string, unknown>;
}

/** Where each older name has the tool's arguments and the device's id. */
const SLOTS = new Map([
  ["system:run_on_device", { args: "arguments", device: "deviceId" }],
  ["core:device_run", { args: "args", device: "device" }],
]);

/** @deprecated The same call as one of `device:<tool>`, or undefined for any
 *  other action and for a call that the older action refuses: one that names no
 *  tool, has an account, or holds anything under another name than the action's. */
export function olderDeviceCall(
  actionName: string,
  saved: Record<string, unknown>,
  account?: string | null,
): DeviceCall | undefined {
  const slots = SLOTS.get(actionName);
  if (!slots || account) return undefined;
  const { operation, [slots.args]: args, [slots.device]: device, ...unknown } = saved;
  if (Object.keys(unknown).length > 0) return undefined;
  if (typeof operation !== "string" || !operation) return undefined;
  if (args != null && typeof args !== "object") return undefined;
  return {
    actionName: `device:${operation.replace(/^device:/, "")}`,
    ...(typeof device === "string" && device ? { account: device } : {}),
    args: (args ?? {}) as Record<string, unknown>,
  };
}

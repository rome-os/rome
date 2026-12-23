// Which device the guardian sent a turn from, as the turn's thread context
// carries it to the actions the turn runs.

import type { ThreadContext } from "@rome-os/app-runtime";

/** The header the Rome app sends its node device id in, with each message it sends. */
export const ASKING_DEVICE_HEADER = "x-rome-device";

/** The turn's thread-context key for the device the guardian sent from. */
const ASKING_DEVICE = "askingDeviceId";

const DEVICE_ID = /^[A-Za-z0-9-]{1,100}$/;

/**
 * The thread context of a turn the guardian started from `deviceId`, the node
 * device id the app sends with the message. Unchanged for a missing or
 * malformed id.
 */
export function withAskingDevice<T extends object>(context: T, deviceId: string | undefined): T {
  return deviceId && DEVICE_ID.test(deviceId) ? { ...context, [ASKING_DEVICE]: deviceId } : context;
}

/** The device the guardian started the turn from, or undefined (web, routines). */
export function askingDeviceOf(context: ThreadContext | undefined): string | undefined {
  const value = (context as Record<string, unknown> | undefined)?.[ASKING_DEVICE];
  return typeof value === "string" ? value : undefined;
}

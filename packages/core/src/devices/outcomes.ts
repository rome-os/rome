// How a request to a device or to Rome Cloud ends when it gives no result, and
// which answer of Rome Node means which. Contract: devices.ts.

import { Data } from "effect";
import type { NoAnswer, NotRun, ToolResult } from "./devices.js";

export class NotRunError
  extends Data.TaggedError("NotRun")<{ reason: NotRun["reason"]; message: string }>
  implements NotRun {}

export class NoAnswerError
  extends Data.TaggedError("NoAnswer")<{ message: string; cause?: unknown }>
  implements NoAnswer {}

export const notRun = (reason: NotRun["reason"], message: string) =>
  new NotRunError({ reason, message });

export const unavailable = (detail: string) =>
  notRun("unavailable", `Rome cannot reach devices now, so nothing was sent. ${detail}`);

/** Why Rome Node itself cannot be used, and the step that helps. */
export const SERVICE = {
  notSetUp:
    "Rome's device service is not set up, because this Rome is not linked to Rome Cloud. The person links it with Reconnect in Settings › Advanced › Diagnosis.",
  notRunning:
    "Rome's device service is not running and did not start. The person can start it in Settings › Devices.",
  otherVersion:
    "Another version of Rome's device service is still running and has to be restarted. Settings › Devices says how.",
};

/** What a device returned, as a tool's result. */
export function resultOf(value: unknown): ToolResult {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return {
    content: [{ type: "text", text }],
    ...(value !== null && typeof value === "object" && !Array.isArray(value)
      ? { structuredContent: value as Record<string, unknown> }
      : {}),
  };
}

const unsure = (device: string, tool: string, message: string) =>
  new NoAnswerError({
    message: `${device} was asked to run ${tool} and does not know whether it happened. ${message}`,
  });

/** How a call that Rome Node or the device answered with an error code ended. */
export function failureOf(
  {
    code,
    message,
    kind,
    details,
  }: { code: string; message: string; kind?: string; details?: Record<string, unknown> },
  { device, tool }: { device: string; tool: string },
): ToolResult | NotRunError | NoAnswerError {
  // What ran it stopped halfway.
  if (kind === "interrupted") return unsure(device, tool, message);
  // The client answers so, in place of a throw, for the tools of app windows.
  if (details?.code === "daemon_version_mismatch") return unavailable(SERVICE.otherVersion);
  switch (code) {
    // The gateway had no connection of the device to pass the call to.
    case "target_unavailable":
      return notRun(
        "offline",
        `${device} is offline, or its Rome app is not open. Nothing was sent, and nothing runs later. Ask the person to open the Rome app on it, then call again.`,
      );
    // It is switched on, and the system refuses it or was never asked. The
    // device's own words name only the step for the second.
    case "not_connected":
      return notRun(
        "off",
        `${tool} did not run on ${device}, whose system does not allow it. The person allows it in that device's own settings. If the system never asked them, it asks when they turn it on in the Rome app there.`,
      );
    // The device checks these before it runs anything. Its own words say where
    // to turn the ability on, or what its system must allow.
    case "live_off":
    case "computer_use_off":
    case "needs_system_permission":
      return notRun("off", message);
    case "unsupported_action":
      return notRun("unknown_tool", `${device} does not know ${tool}. ${message}`);
    // `invalid_request`, `invalid_message` and `message_too_large` come from
    // this side of the device, `invalid_args` from the device.
    case "invalid_args":
    case "invalid_request":
    case "invalid_message":
    case "message_too_large":
      return notRun("bad_arguments", message);
    // Rome Node has no connection to the gateway, or its queue is full; or the
    // device has no room for the call, could not log it, or got a new connection
    // first. None ran it.
    case "gateway_unavailable":
    case "busy":
    case "connection_replaced":
    case "audit_unavailable":
      return notRun("unavailable", `${message} ${tool} did not run on ${device}.`);
    case "not_configured":
      return unavailable(SERVICE.notSetUp);
    // The device answered, and cannot tell itself.
    case "action_outcome_unknown":
      return unsure(device, tool, message);
    case "unknown_outcome":
      return new NoAnswerError({
        message: `${device} was asked to run ${tool}, and no answer came. It may have run. Check before you call it again.`,
      });
    default: {
      const text = `${code}: ${message}${details ? ` ${JSON.stringify(details)}` : ""}`;
      return { content: [{ type: "text", text }], isError: true };
    }
  }
}

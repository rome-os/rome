import { isWindowOccluder } from "./occluder.js";
import { actionError, type ActionResponse } from "../actions.js";

type Kind = "interrupted" | "stale" | "blocked" | "unavailable";

const unavailable: Record<string, string> = {
  computer_use_off:
    "Ask the person to turn on Computer Use on the Mac and continue in chat until it is available.",
  computer_use_unsupported_platform: "Choose a Mac with Computer Use enabled.",
  computer_use_helper_missing:
    "Ask the person to install the signed Rome Computer Use helper on the Mac.",
  invalid_helper_bundle:
    "Ask the person to reinstall the signed Rome Computer Use helper on the Mac.",
  unsupported_version: "Update the device host and helper before using window sessions.",
  method_unavailable: "Update the device host and helper before using window sessions.",
  unsupported_action:
    "Check the available actions and update the device host if window sessions are missing.",
  daemon_version_mismatch: "Restart the caller daemon with the updated Rome CLI.",
  window_in_use: "Choose another window or wait for its current session to end.",
  window_already_bound: "Choose a free window or wait for its current session to end.",
  window_focus_unavailable:
    "Focus that window within its app before sending keys, or use an element action such as click or set_value.",
  action_outcome_unknown: "Observe again to determine which steps ran before continuing.",
  unknown_outcome: "Observe the window to check what the Mac did before sending further input.",
  target_unavailable:
    "Ask the person to reconnect the Mac and continue in chat while it is offline.",
  gateway_unavailable: "Check the device connection and continue in chat while it is offline.",
  connection_closed: "Reconnect the Mac and observe its current window state before continuing.",
  console_unavailable: "Ask the person to unlock the Mac and return to their desktop.",
  queue_timeout:
    "The Mac could not start this request in time. Try again when the other window calls finish.",
  helper_outdated:
    "The Mac is updating Computer Use while another session still holds a window. Continue in chat and try again in a few minutes.",
  too_many_sessions:
    "This host has 8 open sessions. Unbind a window you opened and no longer need, or continue in chat and try again later.",
  screenshot_requires_binary: "Save the screenshot with --output FILE.",
  output_too_large: "Observe a smaller part of the window or omit the screenshot.",
  capture_limit: "Observe a smaller part of the window or omit the screenshot.",
  message_too_large: "Reduce the request size before sending it again.",
  window_coordinate_out_of_bounds: "Observe the window and choose a point inside the target.",
  action_rejected: "Observe the window again and choose another action the target supports.",
  action_unavailable: "Observe the element and choose an action it currently supports.",
  key_unavailable: "Choose a key supported by the Mac's keyboard layout.",
  invalid_value: "Check the value accepted by this element before sending it again.",
  invalid_request:
    "Check the arguments against the device's usage before sending the request again.",
  audit_unavailable: "Ask the person to restore the device's audit log before continuing.",
  not_configured: "Configure the caller's Rome credentials before using the device.",
  instance_token_required: "Configure the instance credentials before using the device.",
};

const checkMac =
  "Continue in chat and ask the person to check the Mac before using the window again.";

function guidance(
  code: string,
  details: Record<string, unknown>,
  interrupted: boolean,
): [Kind, string] {
  switch (code) {
    case "device_sessions_full": {
      const advice = details.hasOpenSessions
        ? "Unbind a window you opened and no longer need, or continue in chat and try again later."
        : "Continue in chat and try again later.";
      return ["unavailable", `All 32 session slots on this Mac are in use. ${advice}`];
    }
    case "capture_ended":
      return [
        "interrupted",
        "Screen sharing stopped during this call. The session stays, and its next call starts sharing again. Observe the window before deciding whether to call again or continue another way.",
      ];
    case "connection_closed":
    case "session_stopped":
      return interrupted
        ? [
            "interrupted",
            "The Mac's helper stopped during this call and this connection's sessions ended. Input may already have run. List the windows and bind again, or continue another way.",
          ]
        : ["unavailable", unavailable[code] ?? checkMac];
    case "request_timeout":
      return interrupted
        ? [
            "interrupted",
            "The helper timed out and released this connection's windows. Input may already have run. Check the window before sending more input.",
          ]
        : [
            "unavailable",
            "Check the window state before deciding whether another request is needed.",
          ];
    case "element_unavailable":
      return ["stale", "Observe the window again and select a current element."];
    case "binding_not_found":
    case "binding_unavailable":
    case "process_identity_changed":
    case "session_expired":
      return ["stale", "List the available windows and bind the target again with computer.bind."];
    case "window_unavailable":
      return [
        "stale",
        "Observe the window again if you have a session. If the window closed, list the available windows and bind the target.",
      ];
    case "security_prompt_active":
      return [
        "blocked",
        "Ask the person to resolve the macOS password prompt before using the window.",
      ];
    case "blocked_app":
    case "app_blocked":
      return [
        "blocked",
        "Choose an allowed window or ask the person to handle the protected task.",
      ];
    case "window_occluded": {
      const blocker = details.occluder;
      if (isWindowOccluder(blocker)) {
        const alert = blocker.bundleId
          ? blocker.bundleId === "com.apple.accessibility.universalAccessAuthWarn"
          : blocker.app === "universalAccessAuthWarn";
        return [
          "blocked",
          alert
            ? "Ask the person to resolve the macOS permission alert covering the window, then observe the target again."
            : `Ask the person to move the covering window from ${JSON.stringify(blocker.app)}, then observe the target again.`,
        ];
      }
      return [
        "blocked",
        "Ask the person to clear the covering window, then observe the target again.",
      ];
    }
    case "accessibility_permission_required":
    case "screen_recording_permission_required":
    case "permissions_expired":
    case "needs_system_permission": {
      const missing = Array.isArray(details.missing) ? details.missing : [];
      const names =
        [
          (missing.includes("accessibility") || code === "accessibility_permission_required") &&
            "Accessibility",
          (missing.includes("screen_recording") ||
            code === "screen_recording_permission_required") &&
            "Screen Recording",
        ]
          .filter(Boolean)
          .join(" and ") || "the missing macOS permissions";
      const guide = details.guideOpened ? "using the open setup guide" : "in System Settings";
      return [
        "unavailable",
        `Ask the person to grant ${names} ${guide} and continue in chat while they do so.`,
      ];
    }
    default:
      return ["unavailable", Object.hasOwn(unavailable, code) ? unavailable[code] : checkMac];
  }
}

/** Keeps the device's public error code and any more specific code reported by the helper. */
export function computerRefusal(
  code: string,
  details: Record<string, unknown> = {},
  interrupted = false,
) {
  const safe: Record<string, unknown> = { code };
  if (code === "output_too_large" && details.code === "capture_limit") safe.code = details.code;
  if (code === "gateway_unavailable" && details.code === "daemon_version_mismatch")
    safe.code = details.code;
  if (code === "device_sessions_full" && details.hasOpenSessions === true)
    safe.hasOpenSessions = true;
  if (Array.isArray(details.missing))
    safe.missing = details.missing.filter((x) => x === "accessibility" || x === "screen_recording");
  if (typeof details.guideOpened === "boolean") safe.guideOpened = details.guideOpened;
  if (isWindowOccluder(details.occluder)) safe.occluder = details.occluder;
  for (const key of ["completedSteps", "failedStep"]) {
    const n = details[key];
    if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) safe[key] = n;
  }
  if (details.failedPhase === "observe") safe.failedPhase = "observe";
  const [kind, message] = guidance(
    safe.code === "daemon_version_mismatch" ? safe.code : code,
    safe,
    interrupted,
  );
  return actionError(code, message, safe, kind);
}

export function classifyComputerResponse(action: string, response: ActionResponse): ActionResponse {
  if (response.ok || typeof action !== "string" || !action.startsWith("computer.")) return response;
  const { code, kind, details } = response.error;
  return computerRefusal(code, details, kind === "interrupted");
}

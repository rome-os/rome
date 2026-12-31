import { isWindowOccluder } from "./occluder.js";
import { actionError, type ActionResponse } from "../actions.js";

type Kind = "interrupted" | "stale" | "blocked" | "unavailable";

const unavailable: Record<string, string> = {
  computer_use_off:
    "Ask the person to turn on Computer Use on the Mac and continue in chat until it is available.",
  computer_use_unsupported_platform: "Choose a Mac with Computer Use enabled.",
  computer_use_helper_missing: "Ask the person to update the Rome app on the Mac.",
  unsupported_version:
    "Ask the person to update the Rome app on the Mac before using app sessions.",
  method_unavailable: "Ask the person to update the Rome app on the Mac before using app sessions.",
  unsupported_action:
    "Check the available actions and update the device host if app sessions are missing.",
  daemon_version_mismatch: "Restart the caller daemon with the updated Rome CLI.",
  ambiguous_app:
    "Several instances match. Use computer.getApps and pass the instanceId for the right windows.",
  app_unavailable: "Use computer.getApps and choose a running app with an eligible window.",
  app_in_use:
    "This running app already has a session. Reuse its session ID if you have it, or wait for release.",
  window_in_use: "Choose another window or wait for its current session to end.",
  window_already_bound: "Choose a free window or wait for its current session to end.",
  window_focus_unavailable:
    "Focus that window within its app before sending keys, or use an element action such as click or set_value.",
  action_outcome_unknown: "Call computer.refresh to determine which steps ran before continuing.",
  unknown_outcome: "Call computer.refresh to check what the Mac did before sending further input.",
  target_unavailable:
    "Ask the person to reconnect the Mac and continue in chat while it is offline.",
  gateway_unavailable: "Check the device connection and continue in chat while it is offline.",
  connection_closed: "Reconnect the Mac and read its current window state before continuing.",
  console_unavailable: "Ask the person to unlock the Mac and return to their desktop.",
  queue_timeout:
    "The Mac could not start this request in time. Try again when the other window calls finish.",
  too_many_sessions:
    "This host has 8 open sessions. Release a session you opened and no longer need, or continue in chat and try again later.",
  screenshot_requires_binary: "Save the screenshot with --output FILE.",
  output_too_large: "Use computer.refresh on a subtree or omit the screenshot.",
  capture_limit: "Use computer.refresh on a subtree or omit the screenshot.",
  message_too_large: "Reduce the request size before sending it again.",
  window_coordinate_out_of_bounds: "Call computer.refresh and choose a point inside the target.",
  action_rejected: "Call computer.refresh again and choose another action the target supports.",
  action_unavailable:
    "Read the element with computer.refresh and choose an action it currently supports.",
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
        ? "Release a session you opened and no longer need, or continue in chat and try again later."
        : "Continue in chat and try again later.";
      return ["unavailable", `All 32 session slots on this Mac are in use. ${advice}`];
    }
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
            "The helper timed out and released this connection's sessions. Input may already have run. Check the window before sending more input.",
          ]
        : [
            "unavailable",
            "Check the window state before deciding whether another request is needed.",
          ];
    case "element_unavailable":
      return ["stale", "Call computer.refresh again and select a current element."];
    case "binding_not_found":
    case "binding_unavailable":
    case "process_identity_changed":
    case "session_expired":
      return [
        "stale",
        "Use computer.getApps to find the target, then call computer.bind with its bundleId.",
      ];
    case "window_unavailable":
      return [
        "stale",
        "Use computer.getApps to find a current window. If bind failed, retry computer.bind. Otherwise call computer.refresh with the existing session and a window from that app.",
      ];
    case "security_prompt_active":
      return [
        "blocked",
        "Ask the person to resolve the macOS password prompt before using the window.",
      ];
    case "screen_capture_prompt_active":
      return [
        "blocked",
        "A macOS system alert may be waiting for screen-access confirmation. Ask the person on the Mac to verify the alert names Rome and requests screen access before clicking Allow, then retry computer.bind if bind failed or call computer.refresh on the existing session.",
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
            ? "Ask the person to resolve the macOS permission alert covering the window, then call computer.refresh again."
            : `Ask the person to move the covering window from ${JSON.stringify(blocker.app)}, then call computer.refresh again.`,
        ];
      }
      return [
        "blocked",
        "Ask the person to clear the covering window, then call computer.refresh again.",
      ];
    }
    // This version's helper never sends it, but a remote Mac on an older Rome app does.
    case "screen_covered": {
      const blocker = details.occluder;
      const owner = isWindowOccluder(blocker)
        ? `A window from ${JSON.stringify(blocker.app)}`
        : "Another app's window";
      return [
        "blocked",
        `${owner} covers the Mac's screen at the level of the lock screen, so Rome cannot use its windows. The Mac is not locked. Ask the person to quit or hide that app, then try again.`,
      ];
    }
    case "accessibility_permission_required":
    case "screen_recording_permission_required":
    case "permissions_expired":
    case "needs_system_permission": {
      const missing = Array.isArray(details.missing) ? details.missing : [];
      const names = [
        (missing.includes("accessibility") || code === "accessibility_permission_required") &&
          "Accessibility",
        (missing.includes("screen_recording") || code === "screen_recording_permission_required") &&
          "Screen Recording",
      ]
        .filter(Boolean)
        .join(" and ");
      const ask = names
        ? `Ask the person to grant ${names} to Rome on the Mac`
        : "Ask the person to set up app windows for Rome on the Mac";
      return [
        "unavailable",
        `${ask}: in the Rome app, open Settings → Permissions and choose Grant access next to Let Rome use this Mac. Continue in chat while they do so.`,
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
  if (isWindowOccluder(details.occluder)) safe.occluder = details.occluder;
  for (const key of ["completedSteps", "failedStep"]) {
    const n = details[key];
    if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) safe[key] = n;
  }
  if (details.failedPhase === "refresh") safe.failedPhase = "refresh";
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

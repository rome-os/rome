import { expect, it } from "@rstest/core";
import { actionError, parseResponse } from "../actions.js";
import { classifyComputerResponse, computerRefusal } from "./refusal.js";

it.each([
  ["capture_ended", "interrupted", "session stays"],
  ["connection_closed", "unavailable", "Reconnect"],
  ["session_expired", "stale", "bind"],
  ["element_unavailable", "stale", "Observe"],
  ["window_unavailable", "stale", "bind"],
  ["process_identity_changed", "stale", "bind"],
  ["security_prompt_active", "blocked", "password prompt"],
  ["console_unavailable", "unavailable", "unlock"],
  ["app_blocked", "blocked", "allowed window"],
  ["blocked_app", "blocked", "allowed window"],
  ["window_occluded", "blocked", "covering window"],
  ["computer_use_off", "unavailable", "turn on"],
  ["needs_system_permission", "unavailable", "continue in chat"],
  ["window_in_use", "unavailable", "another window"],
  ["unsupported_version", "unavailable", "Update"],
  ["unsupported_action", "unavailable", "update"],
  ["target_unavailable", "unavailable", "reconnect"],
  ["computer_use_helper_missing", "unavailable", "install"],
  ["computer_use_unsupported_platform", "unavailable", "Choose a Mac"],
  ["invalid_helper_bundle", "unavailable", "reinstall"],
  ["action_rejected", "unavailable", "Observe the window"],
  ["action_outcome_unknown", "unavailable", "Observe"],
  ["window_focus_unavailable", "unavailable", "click or set_value"],
  ["screenshot_requires_binary", "unavailable", "--output FILE"],
  ["invalid_request", "unavailable", "arguments"],
  ["unexpected_failure", "unavailable", "check the Mac"],
])("classifies %s for old and current device responses", (code, kind, advice) => {
  const error = actionError(code, "legacy");
  const response = classifyComputerResponse("computer.act", error);
  expect(response).toEqual({
    type: "response",
    ok: false,
    error: { code, kind, message: expect.stringContaining(advice), details: { code } },
  });
  expect(classifyComputerResponse("computer.act", parseResponse(response)!)).toEqual(response);
  expect(classifyComputerResponse("exec", error)).toBe(error);
});

it("distinguishes a hard timeout that ended every session from an expired queued request", () => {
  expect(computerRefusal("request_timeout").error.kind).toBe("unavailable");
  const terminal = computerRefusal("request_timeout", {}, true);
  expect(terminal.error.kind).toBe("interrupted");
  expect(classifyComputerResponse("computer.bind", terminal)).toEqual(terminal);
});

it("reports a helper that stopped during the call as an interruption", () => {
  const stopped = computerRefusal("connection_closed", {}, true);
  expect(stopped.error).toMatchObject({
    kind: "interrupted",
    message: expect.stringContaining("bind again"),
  });
  expect(classifyComputerResponse("computer.act", stopped)).toEqual(stopped);
});

it("carries only refusal metadata when reading an older device", () => {
  const details = {
    code: "fake",
    completedSteps: 2,
    failedStep: 2,
    secret: "private",
    occluder: { extra: "private" },
  };
  const refusal = classifyComputerResponse(
    "computer.act",
    actionError("app_blocked", "ignored", details),
  );
  expect(refusal).toMatchObject({
    error: { details: { code: "app_blocked", completedSteps: 2, failedStep: 2 } },
  });
  expect(JSON.stringify(refusal)).not.toContain("private");
});

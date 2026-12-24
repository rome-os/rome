import { expect, it } from "@rstest/core";
import { actionError, parseResponse } from "../actions.js";
import { classifyComputerResponse, computerRefusal } from "./refusal.js";

it.each([
  ["connection_closed", "unavailable", "Reconnect"],
  ["session_expired", "stale", "bind"],
  ["element_unavailable", "stale", "computer.refresh"],
  ["window_unavailable", "stale", "computer.refresh"],
  ["process_identity_changed", "stale", "bind"],
  ["security_prompt_active", "blocked", "password prompt"],
  ["screen_capture_prompt_active", "blocked", "clicking Allow"],
  ["console_unavailable", "unavailable", "unlock"],
  ["screen_covered", "blocked", "is not locked"],
  ["app_blocked", "blocked", "allowed window"],
  ["blocked_app", "blocked", "allowed window"],
  ["window_occluded", "blocked", "covering window"],
  ["computer_use_off", "unavailable", "turn on"],
  ["needs_system_permission", "unavailable", "Continue in chat"],
  ["app_in_use", "unavailable", "Reuse its session ID"],
  ["window_in_use", "unavailable", "another window"],
  ["unsupported_version", "unavailable", "update the Rome app"],
  ["unsupported_action", "unavailable", "update"],
  ["target_unavailable", "unavailable", "reconnect"],
  ["computer_use_helper_missing", "unavailable", "update the Rome app"],
  ["computer_use_unsupported_platform", "unavailable", "Choose a Mac"],
  ["action_rejected", "unavailable", "computer.refresh"],
  ["action_outcome_unknown", "unavailable", "computer.refresh"],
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

it("explains how to recover when no window was ready at bind time", () => {
  const failure = classifyComputerResponse("computer.bind", actionError("window_unavailable", ""));
  expect(failure).toMatchObject({
    error: { message: expect.stringMatching(/computer\.getApps.*computer\.bind/) },
  });
});

it("keeps screen capture prompt guidance conditional and covers bind and refresh", () => {
  const failure = classifyComputerResponse(
    "computer.bind",
    actionError("screen_capture_prompt_active", ""),
  );
  expect(failure).toMatchObject({
    error: {
      code: "screen_capture_prompt_active",
      kind: "blocked",
      message: expect.stringMatching(
        /may be waiting.*verify the alert names Rome.*clicking Allow.*computer\.bind.*computer\.refresh/,
      ),
    },
  });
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

it("keeps the covering app's name in a reply from a Mac on an older Rome app", () => {
  const occluder = {
    pid: 505,
    bundleId: "com.example.cover",
    app: "Cover",
    layer: 2147483631,
    window: 4754,
    bounds: [0, 0, 1920, 1080],
  };
  const reply = actionError("screen_covered", "", { code: "screen_covered", occluder });
  expect(classifyComputerResponse("computer.getApps", reply)).toMatchObject({
    error: {
      code: "screen_covered",
      kind: "blocked",
      message: expect.stringMatching(/^A window from "Cover" covers .*The Mac is not locked\./),
      details: { occluder },
    },
  });
});

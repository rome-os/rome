import { describe, expect, it } from "@rstest/core";
import { answerOfStatus } from "./status-receiver.js";

describe("answerOfStatus", () => {
  it.each([
    [200, "taken"],
    [204, "taken"],
    [503, "not_yet"],
    [429, "not_yet"],
    [409, "not_yet"],
    [400, "rejected"],
    [401, "rejected"],
  ] as const)("reads HTTP %i as %s", (status, answer) => {
    expect(answerOfStatus(status)).toBe(answer);
  });

  it.each([302, 404, 405, 500])("reads HTTP %i as a failure", (status) => {
    expect(() => answerOfStatus(status)).toThrow(`answered HTTP ${status}`);
  });
});

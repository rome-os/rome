import { describe, expect, it } from "@rstest/core";
import { isWorkingTool } from "./message-status.js";

describe("isWorkingTool", () => {
  it("counts showing a connect card as an answer, under either name, never as work", () => {
    expect(isWorkingTool("connect_service")).toBe(false);
    expect(isWorkingTool("connect_card")).toBe(false);
    expect(isWorkingTool("chat_start")).toBe(true);
  });
});

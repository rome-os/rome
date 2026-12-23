import { describe, expect, it } from "@rstest/core";
import { createWorkingLines, workOf } from "./working-lines.js";

describe("working lines", () => {
  it("knows a call's work from its tool, or from the action it names", () => {
    expect(workOf("mcp__concierge__chat_start", "")).toBe("chat_start");
    expect(workOf("WebSearch", "")).toBe("websearch");
    expect(workOf("mcp__rome__execute_action", '{"json_args": {}, "action_')).toBeNull();
    expect(workOf("mcp__rome__execute_action", '{"action_name": "system:run_on_device"')).toBe(
      "run_on_device",
    );
    const phone = workOf("mcp__rome__execute_action", '{"action_name": "device:calendar.create"');
    expect(createWorkingLines().next(phone!, "en")).toBe("Let me check on your device.");
  });

  it("has lines only for slow work, each kind's taken in turn", () => {
    const lines = createWorkingLines();
    expect(lines.next("chat_list", "zh")).toBeNull();
    expect(lines.next("read", "en")).toBeNull();
    expect(lines.next("websearch", "zh")).toBe("我上网查一下。");
    expect(lines.next("chat_start", "zh")).toBe("好，我交给人去办。");
    expect(lines.next("websearch", "zh")).toBe("我搜一下。");
    // Two actions of one kind share its turn.
    expect(lines.next("personal_data_catalog", "zh")).toBe("我看一下你的数据。");
    expect(lines.next("personal_data_query", "zh")).toBe("我翻一下你的记录。");
    expect(lines.next("websearch", "zh")).toBe("我上网查一下。");
  });
});

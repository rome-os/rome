import { describe, expect, it } from "@rstest/core";
import {
  ChatInstructionsError,
  changedInstructions,
  chatInstructionsBlock,
  NO_INSTRUCTIONS,
  taskInstructionsSection,
} from "./chat-instructions.js";

const NOW = new Date("2026-12-04T08:00:00Z");

describe("changedInstructions", () => {
  it("replaces the notes, adds decisions at the end and removes them by id", () => {
    const added = changedInstructions(
      NO_INSTRUCTIONS,
      {
        notes: "  Tell me less.  ",
        addDecisions: [{ text: "Always  metric", source: "公制", taskId: "t1" }],
      },
      NOW,
    );
    expect(added).toEqual({
      notes: "Tell me less.",
      decisions: [
        {
          id: expect.any(String),
          text: "Always metric",
          source: "公制",
          taskId: "t1",
          at: NOW.toISOString(),
        },
      ],
    });
    const [decision] = added.decisions;
    expect(changedInstructions(added, { notes: "", removeDecisions: [decision.id] })).toEqual(
      NO_INSTRUCTIONS,
    );
  });

  it("refuses a decision without its text or the guardian's words", () => {
    for (const change of [
      { addDecisions: [{ source: "x" }] },
      { addDecisions: [{ text: "x" }] },
      { addDecisions: [{ text: "x".repeat(301), source: "x" }] },
      { notes: 3 },
    ]) {
      expect(() => changedInstructions(NO_INSTRUCTIONS, change)).toThrow(ChatInstructionsError);
    }
  });

  it("counts an id that names no decision as removed already", () => {
    expect(changedInstructions(NO_INSTRUCTIONS, { removeDecisions: ["missing"] })).toEqual(
      NO_INSTRUCTIONS,
    );
  });
});

describe("how the instructions read", () => {
  it("says a chat has none with an empty header, and gives a task nothing", () => {
    expect(chatInstructionsBlock("c1", NO_INSTRUCTIONS)).toBe('<chat_instructions chat="c1"/>');
    expect(taskInstructionsSection(NO_INSTRUCTIONS)).toBeNull();
  });

  it("gives a task the notes and each decision without ids or sources", () => {
    const section = taskInstructionsSection({
      notes: "Discuss first.",
      decisions: [
        { id: "d1", text: "May merge on green CI", source: "合吧", scope: "authorization", at: "" },
      ],
    });
    expect(section).toContain("Their notes: Discuss first.");
    expect(section).toContain("- authorization: May merge on green CI");
    expect(section).not.toContain("d1");
    expect(section).not.toContain("合吧");
  });
});

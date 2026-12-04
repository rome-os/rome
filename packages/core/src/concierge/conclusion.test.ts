import { describe, expect, it } from "@rstest/core";
import {
  answerBody,
  hasNothingToReport,
  NOTHING_TO_REPORT,
  RECURRING_PREFIX,
  recurringOf,
  TASK_ANSWER_INSTRUCTION,
  taskChatInstructions,
} from "./conclusion.js";

describe("answerBody", () => {
  it("drops the recurring line, and keeps the rest as written", () => {
    const text = [
      "| Day | Plan |",
      "|---|---|",
      "| Sat | Lake |",
      "",
      "```",
      "a",
      "",
      "",
      "b",
      "```",
      `${RECURRING_PREFIX} every day at 10:00`,
    ].join("\n");
    expect(answerBody(text)).toBe(
      ["| Day | Plan |", "|---|---|", "| Sat | Lake |", "", "```", "a", "", "", "b", "```"].join(
        "\n",
      ),
    );
    expect(answerBody("No line.")).toBe("No line.");
  });

  it("keeps a recurring line inside a code block, and drops only the one recurringOf reads", () => {
    const text = [
      "```yaml",
      `${RECURRING_PREFIX} sample`,
      "```",
      `${RECURRING_PREFIX} every day at 10:00`,
      `${RECURRING_PREFIX} each Monday`,
    ].join("\n");
    expect(recurringOf(text)).toBe("every day at 10:00");
    expect(answerBody(text)).toBe(
      ["```yaml", `${RECURRING_PREFIX} sample`, "```", `${RECURRING_PREFIX} each Monday`].join(
        "\n",
      ),
    );
  });

  it("is empty for an answer that is only its recurring line", () => {
    expect(answerBody(`${RECURRING_PREFIX} daily`)).toBe("");
    expect(recurringOf("No wish here.")).toBeNull();
  });
});

describe("hasNothingToReport", () => {
  it("holds for an answer that is only the fixed line, a recurring line aside", () => {
    expect(hasNothingToReport(NOTHING_TO_REPORT)).toBe(true);
    expect(hasNothingToReport(`  ${NOTHING_TO_REPORT}\n`)).toBe(true);
    expect(hasNothingToReport(`${NOTHING_TO_REPORT}\n${RECURRING_PREFIX} daily`)).toBe(true);
    expect(hasNothingToReport(`Saved it. ${NOTHING_TO_REPORT}`)).toBe(false);
  });
});

describe("the instruction every task chat gets", () => {
  it("says the answer reaches the guardian word for word, as long as its content needs", () => {
    expect(TASK_ANSWER_INSTRUCTION).toContain(
      "forwards your final answer to the guardian word for word",
    );
    expect(TASK_ANSWER_INSTRUCTION).toContain("as long as its content needs and no longer");
    expect(TASK_ANSWER_INSTRUCTION).toContain("lead with the result");
    expect(TASK_ANSWER_INSTRUCTION).not.toMatch(/conclusion section|rome:conclusion|Kind:/);
    // No word or character count: the task sizes its answer.
    expect(TASK_ANSWER_INSTRUCTION).not.toMatch(/\d+ (characters|words)/);
  });

  it("puts long reference material in a file the answer links", () => {
    expect(TASK_ANSWER_INSTRUCTION).toContain("Long reference material");
    expect(TASK_ANSWER_INSTRUCTION).toContain("goes in a file");
    expect(TASK_ANSWER_INSTRUCTION).toContain("link it with a Markdown link to its absolute path");
  });

  it("reports milestones only at their moments", () => {
    expect(TASK_ANSWER_INSTRUCTION).toContain("record a milestone with `progress_report`");
    expect(TASK_ANSWER_INSTRUCTION).toContain("Never on a timer");
  });

  it("keeps cards to a few key numbers, and puts itineraries, steps and comparisons in the body", () => {
    expect(TASK_ANSWER_INSTRUCTION).toContain(
      "Show a card with `show_card` only for a few key numbers against their usual ranges",
    );
    expect(TASK_ANSWER_INSTRUCTION).toContain(
      "An itinerary, steps, or options compared side by side go in the body of your answer, as a Markdown table",
    );
    expect(TASK_ANSWER_INSTRUCTION).toContain("Never point the body at a card");
    expect(TASK_ANSWER_INSTRUCTION).toContain("the guardian may receive only the card");
    expect(TASK_ANSWER_INSTRUCTION).toContain("as its callout");
  });

  it("gives a result that only carries out the guardian's own choice the fixed no-news line", () => {
    expect(TASK_ANSWER_INSTRUCTION).toContain("only confirms or carries out what they just chose");
    expect(TASK_ANSWER_INSTRUCTION).toContain(
      `your whole answer is then exactly "${NOTHING_TO_REPORT}", word for word`,
    );
  });

  it("leaves recurring work to the Concierge's schedule, and keeps the task's own checks", () => {
    expect(TASK_ANSWER_INSTRUCTION).toContain("set up no routine or schedule yourself");
    expect(TASK_ANSWER_INSTRUCTION).toContain(`starting with "${RECURRING_PREFIX}"`);
    expect(TASK_ANSWER_INSTRUCTION).toContain(
      "write no such line at all, not even one that says none was asked",
    );
    expect(TASK_ANSWER_INSTRUCTION).toContain(
      "Checks you defer while you work on the task are yours",
    );
  });

  it("speaks to the guardian as you, and follows the language of their request", () => {
    expect(TASK_ANSWER_INSTRUCTION).toContain('call them "you"');
    expect(TASK_ANSWER_INSTRUCTION).toContain(
      "in the language of the guardian's request as your brief gives it",
    );
    expect(TASK_ANSWER_INSTRUCTION).not.toMatch(/English|Chinese|dashboard/);
  });
});

describe("taskChatInstructions", () => {
  const chats = new Map([
    ["task-1", { triggerKind: "concierge" }],
    ["plain-1", { triggerKind: null }],
  ]);
  const instructions = taskChatInstructions({
    webchatRepo: { getSession: async (id: string) => chats.get(id) ?? null },
  } as never);
  const webchat = (threadId: string) => ({ channel: "webchat", threadId });

  it("answers the instruction for a task chat only", async () => {
    expect(await instructions(webchat("task-1") as never)).toBe(TASK_ANSWER_INSTRUCTION);
    expect(await instructions(webchat("plain-1") as never)).toBeNull();
    expect(await instructions(webchat("missing") as never)).toBeNull();
    expect(await instructions({ channel: "telegram", threadId: "task-1" } as never)).toBeNull();
    expect(await instructions(undefined)).toBeNull();
  });

  it("adds the instructions of the chat the task came from", async () => {
    const withSource = taskChatInstructions({
      webchatRepo: { getSession: async (id: string) => chats.get(id) ?? null },
      sourceInstructions: async () => "## Chat instructions\n\nDiscuss first.",
    } as never);
    expect(await withSource(webchat("task-1") as never)).toBe(
      `${TASK_ANSWER_INSTRUCTION}\n\n## Chat instructions\n\nDiscuss first.`,
    );
  });
});

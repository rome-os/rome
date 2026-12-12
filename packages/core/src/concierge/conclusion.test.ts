import { describe, expect, it } from "@rstest/core";
import {
  answerBody,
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

describe("the instruction every task chat gets", () => {
  it("has the task answer freely, for the Concierge to read whole", () => {
    expect(TASK_ANSWER_INSTRUCTION).toContain("It reads your final answer whole");
    expect(TASK_ANSWER_INSTRUCTION).toContain("in the language of the guardian's request");
    // No length rule, no conclusion section, no kind.
    expect(TASK_ANSWER_INSTRUCTION).not.toMatch(
      /conclusion|rome:conclusion|Kind:|word for word|no longer|Nothing to report/,
    );
    expect(TASK_ANSWER_INSTRUCTION).not.toMatch(/\d+ (characters|words|sentences)/);
  });

  it("resolves the question before it answers, without claiming certainty it lacks", () => {
    expect(TASK_ANSWER_INSTRUCTION).toContain("Resolve what was asked before you answer.");
    expect(TASK_ANSWER_INSTRUCTION).toContain("only once reasonable avenues are exhausted");
    expect(TASK_ANSWER_INSTRUCTION).toContain("keep what is uncertain marked as uncertain");
  });

  it("links a file it writes by its absolute path", () => {
    expect(TASK_ANSWER_INSTRUCTION).toContain("goes in your working folder");
    expect(TASK_ANSWER_INSTRUCTION).toContain("a Markdown link to its absolute path");
  });

  it("names anything lasting it added or changed", () => {
    expect(TASK_ANSWER_INSTRUCTION).toContain(
      "Name anything lasting you added or changed, such as an app, skill or workflow, and where it is.",
    );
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
    expect(TASK_ANSWER_INSTRUCTION).toContain("the guardian may receive only the card");
    expect(TASK_ANSWER_INSTRUCTION).toContain("as its callout");
  });

  it("leaves every later word to the guardian to the Concierge, and keeps the task's own checks", () => {
    expect(TASK_ANSWER_INSTRUCTION).toContain(
      "Telling the guardian something at a later time, once or again and again, is the Concierge's, never yours",
    );
    expect(TASK_ANSWER_INSTRUCTION).toContain(
      "set up no routine, schedule or `defer` that would tell them later",
    );
    expect(TASK_ANSWER_INSTRUCTION).toContain(`starting with "${RECURRING_PREFIX}"`);
    expect(TASK_ANSWER_INSTRUCTION).toContain(
      "When they want to be told something once at a later time, say in your answer what and when",
    );
    expect(TASK_ANSWER_INSTRUCTION).toContain(
      "write no such line at all, not even one that says none was asked",
    );
    expect(TASK_ANSWER_INSTRUCTION).toContain(
      "A check you `defer` for your own work, such as looking at CI again in three minutes, is yours to keep",
    );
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

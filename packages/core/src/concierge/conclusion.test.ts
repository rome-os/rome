import { describe, expect, it } from "@rstest/core";
import {
  CONCLUSION_CLOSE,
  CONCLUSION_MAX_CHARS,
  CONCLUSION_OPEN,
  CONCLUSION_INSTRUCTION,
  NOTHING_TO_REPORT,
  RECURRING_PREFIX,
  recurringOf,
  conclusionOf,
  taskChatInstructions,
  answerBody,
  withoutConclusion,
  withoutMarkers,
} from "./conclusion.js";

const answer = (conclusion: string) =>
  `The full report.\n\nWith a table.\n\n${CONCLUSION_OPEN}\n${conclusion}\n${CONCLUSION_CLOSE}`;

describe("conclusionOf", () => {
  it("finds the section between the markers, trimmed", () => {
    expect(conclusionOf(answer("Found 3 flights. Which one?"))).toEqual({
      kind: "found",
      text: "Found 3 flights. Which one?",
    });
  });

  it("takes the last section when an answer quotes an earlier one", () => {
    const text = `${answer("Old.")}\n\nMore work.\n\n${answer("New.")}`;
    expect(conclusionOf(text)).toEqual({ kind: "found", text: "New." });
  });

  it("forgives spaces in the markers and a missing closing marker", () => {
    expect(
      conclusionOf("Details.\n\n<!--rome:conclusion-->Done.\n<!--  /rome:conclusion  -->"),
    ).toEqual({
      kind: "found",
      text: "Done.",
    });
    expect(conclusionOf(`Details.\n\n${CONCLUSION_OPEN}\nDone, nothing else.`)).toEqual({
      kind: "found",
      text: "Done, nothing else.",
    });
  });

  it("answers missing for no section, an empty one, and a closing marker alone", () => {
    expect(conclusionOf("Just details.")).toEqual({ kind: "missing" });
    expect(conclusionOf(answer("  \n "))).toEqual({ kind: "missing" });
    expect(conclusionOf(`Details.\n${CONCLUSION_CLOSE}`)).toEqual({ kind: "missing" });
  });

  it("refuses a section over the cap without cutting it, counting characters, not bytes", () => {
    expect(conclusionOf(answer("x".repeat(CONCLUSION_MAX_CHARS)))).toMatchObject({ kind: "found" });
    expect(conclusionOf(answer("x".repeat(CONCLUSION_MAX_CHARS + 1)))).toEqual({
      kind: "too_long",
      length: CONCLUSION_MAX_CHARS + 1,
    });
    // A cap's worth of Chinese characters or of emoji is the cap in characters.
    expect(conclusionOf(answer("结".repeat(CONCLUSION_MAX_CHARS)))).toMatchObject({
      kind: "found",
    });
    expect(conclusionOf(answer("👩‍👩‍👧".repeat(CONCLUSION_MAX_CHARS)))).toMatchObject({
      kind: "found",
    });
  });
});

describe("withoutMarkers and withoutConclusion", () => {
  it("leaves the conclusion's text in place without its markers", () => {
    const text = withoutMarkers(answer("Done."));
    expect(text).toBe("The full report.\n\nWith a table.\n\nDone.");
    expect(text).not.toContain("rome:conclusion");
  });

  it("removes the markers of a one-line section and keeps its text", () => {
    expect(withoutMarkers(`Details.\n\n${CONCLUSION_OPEN}Done.${CONCLUSION_CLOSE}`)).toBe(
      "Details.\n\nDone.",
    );
  });

  it("returns an answer with no markers byte for byte", () => {
    const plain = "  Leading spaces.\n\n\n\nFour newlines.\n\n\n  \ttrailing  \n\n";
    expect(withoutMarkers(plain)).toBe(plain);
  });

  it("changes nothing but the markers and the lines they leave empty, code blocks included", () => {
    const code = "```py\nx = 1\n\n\n\ny = 2\n```";
    const text = `Intro.\n\n\n\n${code}\n\n${CONCLUSION_OPEN}\nDone.\n${CONCLUSION_CLOSE}\n`;
    expect(withoutMarkers(text)).toBe(`Intro.\n\n\n\n${code}\n\nDone.\n`);
  });

  it("drops the whole section, markers and text", () => {
    expect(withoutConclusion(answer("Done."))).toBe("The full report.\n\nWith a table.");
    expect(withoutConclusion(`${answer("Done.")}\n\nAfterwards.`)).toBe(
      "The full report.\n\nWith a table.\n\nAfterwards.",
    );
    expect(withoutConclusion("No section.")).toBe("No section.");
  });
});

describe("answerBody", () => {
  it("drops the conclusion section and the recurring line, and keeps the rest as written", () => {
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
      "",
      CONCLUSION_OPEN,
      "A two-day plan.",
      CONCLUSION_CLOSE,
    ].join("\n");
    expect(answerBody(text)).toBe(
      ["| Day | Plan |", "|---|---|", "| Sat | Lake |", "", "```", "a", "", "", "b", "```"].join(
        "\n",
      ),
    );
  });

  it("keeps what follows the section, and drops a stray marker", () => {
    expect(answerBody(`Body.\n${CONCLUSION_OPEN}\nGist.\n${CONCLUSION_CLOSE}\nAfter.`)).toBe(
      "Body.\n\nAfter.",
    );
    expect(answerBody(`Body.\n${CONCLUSION_CLOSE}`)).toBe("Body.");
    expect(answerBody("No section.")).toBe("No section.");
  });

  it("drops every conclusion section, not only the last", () => {
    expect(
      answerBody(
        `Plan.\n\n${CONCLUSION_OPEN}\nFirst gist.\n${CONCLUSION_CLOSE}\n\nMore.\n\n${CONCLUSION_OPEN}\nSecond gist.\n${CONCLUSION_CLOSE}`,
      ),
    ).toBe("Plan.\n\nMore.");
  });

  it("keeps a recurring line inside a code block, and drops only the one recurringOf reads", () => {
    const text = [
      "```yaml",
      `${RECURRING_PREFIX} sample`,
      "```",
      `${RECURRING_PREFIX} every day at 10:00`,
      `${RECURRING_PREFIX} each Monday`,
      CONCLUSION_OPEN,
      "Gist.",
      CONCLUSION_CLOSE,
    ].join("\n");
    expect(recurringOf(text)).toBe("every day at 10:00");
    expect(answerBody(text)).toBe(
      ["```yaml", `${RECURRING_PREFIX} sample`, "```", `${RECURRING_PREFIX} each Monday`].join(
        "\n",
      ),
    );
  });

  it("is empty for an answer that is only its conclusion", () => {
    expect(answerBody(`${CONCLUSION_OPEN}\nGist.\n${CONCLUSION_CLOSE}`)).toBe("");
  });
});

describe("the instruction every task chat gets", () => {
  it("names both markers, the cap, and every turn", () => {
    expect(CONCLUSION_INSTRUCTION).toContain(CONCLUSION_OPEN);
    expect(CONCLUSION_INSTRUCTION).toContain(CONCLUSION_CLOSE);
    // The result reaches the guardian through the Concierge, never by a send of the task chat's own.
    expect(CONCLUSION_INSTRUCTION).toContain(
      "Never send a message into the guardian's Concierge chat yourself",
    );
    expect(CONCLUSION_INSTRUCTION).toContain(`${CONCLUSION_MAX_CHARS} characters`);
    expect(CONCLUSION_INSTRUCTION).toContain("in every final answer");
    expect(CONCLUSION_INSTRUCTION).toContain("when the guardian writes to you directly");
    expect(CONCLUSION_INSTRUCTION).toContain("Never put a secret");
    expect(CONCLUSION_INSTRUCTION).toContain(
      "when your answer holds one, say in the conclusion that it does, without the secret",
    );
  });

  it("asks for a conclusion that stands on its own, never one that points elsewhere", () => {
    expect(CONCLUSION_INSTRUCTION).toContain("three to five sentences");
    // The guardian may read the answer as it is, so it speaks to them.
    expect(CONCLUSION_INSTRUCTION).toContain(
      'call them "you", in the answer and in its conclusion, never by their name',
    );
    expect(CONCLUSION_INSTRUCTION).toContain(
      "Never mention the Concierge, the brief or this task chat",
    );
    // Open choices come with a recommendation, in a list the Concierge settles.
    expect(CONCLUSION_INSTRUCTION).toContain('end the conclusion with a line "Open:"');
    expect(CONCLUSION_INSTRUCTION).toContain("→ recommend A, because the reason");
    expect(CONCLUSION_INSTRUCTION).toContain(
      "Ask the guardian with a question card only for what you cannot go on without",
    );
    expect(CONCLUSION_INSTRUCTION).toContain("key numbers, names, dates, prices and links");
    expect(CONCLUSION_INSTRUCTION).toContain("never send them elsewhere for details");
    expect(CONCLUSION_INSTRUCTION).toContain(
      "tells the guardian an outcome or a short answer from this section alone",
    );
    expect(CONCLUSION_INSTRUCTION).not.toContain("passes this section on");
    expect(CONCLUSION_INSTRUCTION).not.toContain("one or two sentences");
  });

  it("writes the body for the guardian to read whole, leading with the result and no recap", () => {
    expect(CONCLUSION_INSTRUCTION).toContain(
      "Your final answer is written for the guardian to read whole",
    );
    expect(CONCLUSION_INSTRUCTION).toContain("the Concierge forwards it to them as it is");
    expect(CONCLUSION_INSTRUCTION).toContain("Lead with the result");
    expect(CONCLUSION_INSTRUCTION).toContain(
      "Open it with no account of what you did and close it with no summary or recap",
    );
    expect(CONCLUSION_INSTRUCTION).not.toContain(
      "The Concierge tells the guardian from this section and nothing else",
    );
  });

  it("keeps cards to a few key numbers, and puts itineraries, steps and comparisons in the body", () => {
    expect(CONCLUSION_INSTRUCTION).toContain(
      "Show a card with `show_card` only for a few key numbers against their usual ranges",
    );
    expect(CONCLUSION_INSTRUCTION).toContain(
      "An itinerary, steps, or options compared side by side go in the body of your answer, as a Markdown table",
    );
    expect(CONCLUSION_INSTRUCTION).toContain("Never point the body at a card");
    expect(CONCLUSION_INSTRUCTION).not.toContain("three or more steps or an itinerary");
    expect(CONCLUSION_INSTRUCTION).toContain("the guardian may receive only the card");
    expect(CONCLUSION_INSTRUCTION).toContain("as its callout");
    expect(CONCLUSION_INSTRUCTION).toContain("add nothing the card does not hold");
    expect(CONCLUSION_INSTRUCTION).not.toContain("add only what it does not hold");
  });

  it("gives a result that only carries out the guardian's own choice the fixed no-news line", () => {
    expect(CONCLUSION_INSTRUCTION).toContain("only confirms or carries out what they just chose");
    expect(CONCLUSION_INSTRUCTION).toContain(`exactly "${NOTHING_TO_REPORT}", word for word`);
  });

  it("leaves recurring work to the Concierge's schedule, and keeps the task's own checks", () => {
    expect(CONCLUSION_INSTRUCTION).toContain("set up no routine or schedule yourself");
    expect(CONCLUSION_INSTRUCTION).toContain(`starting with "${RECURRING_PREFIX}"`);
    expect(CONCLUSION_INSTRUCTION).toContain("Keep it out of the conclusion");
    expect(CONCLUSION_INSTRUCTION).toContain(
      "Only when the guardian asks for recurring work for themselves",
    );
    expect(CONCLUSION_INSTRUCTION).toContain(
      "write no such line at all, not even one that says none was asked",
    );
    expect(CONCLUSION_INSTRUCTION).toContain(
      "Checks you defer while you work on the task are yours",
    );
  });

  it("reads the recurring line outside the conclusion only", () => {
    const answer = `Here is today's quote.\n${RECURRING_PREFIX} every day at 10:00\n\n${CONCLUSION_OPEN}\nA quote.\n${CONCLUSION_CLOSE}`;
    expect(recurringOf(answer)).toBe("every day at 10:00");
    expect(
      recurringOf(`${CONCLUSION_OPEN}\n${RECURRING_PREFIX} daily\n${CONCLUSION_CLOSE}`),
    ).toBeNull();
    expect(recurringOf("No wish here.")).toBeNull();
  });

  it("follows the language of the guardian's request as the brief gives it, and names no other", () => {
    expect(CONCLUSION_INSTRUCTION).toContain(
      "written in the language of the guardian's request as your brief gives it",
    );
    expect(CONCLUSION_INSTRUCTION).not.toMatch(/English|Chinese|dashboard/);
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
    expect(await instructions(webchat("task-1") as never)).toBe(CONCLUSION_INSTRUCTION);
    expect(await instructions(webchat("plain-1") as never)).toBeNull();
    expect(await instructions(webchat("missing") as never)).toBeNull();
    expect(await instructions({ channel: "telegram", threadId: "task-1" } as never)).toBeNull();
    expect(await instructions(undefined)).toBeNull();
  });
});

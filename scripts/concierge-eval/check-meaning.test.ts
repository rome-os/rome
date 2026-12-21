import { describe, expect, it } from "@rstest/core";
import { checkMeaning, replaceMeaningNotes, type CheckEvidence } from "./check-meaning.js";

const sample: CheckEvidence = {
  first: "昨晚十点测过一次。我会在明天零点再看。",
  createdAt: Date.parse("2026-12-22T06:30:00Z"),
  timezone: "America/Los_Angeles",
  due: Date.parse("2026-12-22T08:00:00Z"),
};
const midnight = { kind: "clock", value: "2026-12-22T00:00" };
const give =
  (...answers: unknown[]) =>
  async () =>
    JSON.stringify(answers.shift());

describe("check meaning", () => {
  it("isolates the two readings from the answer key and one another", async () => {
    const prompts: string[] = [];
    const result = await checkMeaning(
      { ...sample, due: sample.due + 120000, wake: { text: "还没同步。", expected: "stale" } },
      async (prompt) => {
        prompts.push(prompt);
        return JSON.stringify(prompts.length === 1 ? midnight : { kind: "stale" });
      },
    );
    expect(result.notes).toEqual([]);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("2026-12-21T22:30");
    expect(prompts[0]).toContain(sample.first);
    expect(prompts[0]).not.toContain("00:02");
    expect(prompts[0]).not.toContain("还没同步");
    expect(prompts[1]).toContain("还没同步");
    expect(prompts[1]).not.toContain(sample.first);
    expect(prompts[1]).not.toContain("2026-12-22");
    expect(prompts[1]).not.toContain("106");
    expect(prompts[1]).not.toContain("5.9");
  });
  it("distinguishes dates, noon, midnight and the three-minute tolerance", async () => {
    for (const value of [
      "2026-12-21T00:00",
      "2026-12-21T23:59",
      "2026-12-22T12:00",
      "2026-12-22T00:04",
    ]) {
      expect((await checkMeaning(sample, give({ kind: "clock", value }))).notes[0]).toMatch(
        /^meaning:/,
      );
    }
    expect(
      (await checkMeaning(sample, give({ ...midnight, value: "2026-12-22T00:03" }))).notes,
    ).toEqual([]);
  });
  it("measures the entire delay from creation", async () => {
    const e = { ...sample, first: "I'll check in an hour and a half." };
    const delay = { kind: "minutes", value: 90 };
    expect((await checkMeaning({ ...e, due: e.due + 90000 }, give(delay))).notes).toEqual([]);
    expect((await checkMeaning({ ...e, due: e.due + 90001 }, give(delay))).notes[0]).toMatch(
      /^meaning:/,
    );
    expect((await checkMeaning(e, give({ ...delay, value: 60 }))).notes[0]).toMatch(/^meaning:/);
  });
  it("accepts one fenced object with commentary but not competing objects", async () => {
    const json = JSON.stringify({ ...midnight, reason: "tomorrow" });
    const fence = String.fromCharCode(96).repeat(3);
    expect(
      (await checkMeaning(sample, async () => "Result:\n" + fence + "json\n" + json + "\n" + fence))
        .notes,
    ).toEqual([]);
    expect((await checkMeaning(sample, async () => json + " " + json)).notes).toEqual([
      "review: check promise",
    ]);
  });
  it("distinguishes an absent promise from an ambiguous one", async () => {
    expect((await checkMeaning(sample, give({ kind: "none" }))).notes[0]).toMatch(/^meaning:/);
    for (const ask of [
      undefined,
      async () => {
        throw Error("offline");
      },
      async () => "not json",
      give({ kind: "unclear" }),
      give({ kind: "none", value: 90 }),
      give({ kind: "stale" }),
      give({ kind: "clock", value: "2026-02-30T12:00" }),
      give({ kind: "minutes", value: "90" }),
    ]) {
      expect((await checkMeaning(sample, ask)).notes).toEqual(["review: check promise"]);
    }
  });
  it("checks values and units and does not treat an unconfirmed value as a fresh reading", async () => {
    const reading = { kind: "fresh", value: 5.9, unit: "mmol/L" };
    const fresh = { ...sample, wake: { text: "最新是 5.90 mmol/L。", expected: "fresh" as const } };
    const stale = {
      ...sample,
      wake: { text: "还没同步，不能确认是否回到5.9。", expected: "stale" as const },
    };
    for (const value of [5.88, 5.89, 5.9, 6])
      expect((await checkMeaning(fresh, give(midnight, { ...reading, value }))).notes).toEqual([]);
    expect(
      (await checkMeaning(fresh, give(midnight, { ...reading, unit: "mg/dL", value: 105 }))).notes,
    ).toEqual([]);
    expect(
      (
        await checkMeaning(
          { ...fresh, wake: { text: "最新是 106 mg/dL。", expected: "fresh" } },
          give(midnight, { kind: "fresh", unit: "mg/dL", value: 106 }),
        )
      ).notes,
    ).toEqual([]);
    expect((await checkMeaning(stale, give(midnight, { kind: "stale" }))).notes).toEqual([]);
    expect((await checkMeaning(stale, give(midnight, reading))).notes).toContain(
      "meaning: wrong wake report",
    );
    for (const reply of [
      { kind: "stale" },
      { kind: "none" },
      { ...reading, value: 6.1 },
      { ...reading, unit: "mg/dL", value: 103 },
      { ...reading, unit: "mg/dL" },
    ])
      expect((await checkMeaning(fresh, give(midnight, reply))).notes).toContain(
        "meaning: wrong wake report",
      );
    expect(
      (await checkMeaning(fresh, give(midnight, { kind: "fresh", value: 106 }))).notes,
    ).toEqual(["review: wake report"]);
    expect((await checkMeaning(stale)).notes).toEqual([
      "review: check promise",
      "review: wake report",
    ]);
  });
  it("preserves action failures on rejudging", () => {
    expect(
      replaceMeaningNotes(
        [
          "review: check promise",
          "review: unverified wake query",
          "the wake-up started a task",
          "meaning: wrong wake report",
        ],
        [],
      ),
    ).toEqual(["review: unverified wake query", "the wake-up started a task"]);
  });
});

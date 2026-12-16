import { afterEach, describe, expect, it } from "@rstest/core";
import { createTestDb } from "../test/db.js";
import { ConciergeBriefsRepository } from "../db/repositories/concierge-briefs.js";
import { ConciergeBriefRuntime } from "./brief-runtime.js";
import type { BriefCandidate, BriefContext } from "./brief.js";

const closes: (() => void)[] = [];
afterEach(() => {
  for (const close of closes.splice(0)) close();
});
const context: BriefContext = {
  owner: "guardian",
  slot: "morning",
  localDate: "2026-12-15",
  now: 200,
  daylightStart: 100,
};
const candidate = (id = "mail"): BriefCandidate => ({
  id,
  owner: "guardian",
  source: "important_mail",
  fingerprint: "v1",
  firstObservedAt: 120,
  title: "Mail",
  facts: "Alex asks for an answer",
  allowed: true,
});
const selected = (id = "mail") => ({ id, fingerprint: "v1", text: "Alex asks for your answer." });
function setup() {
  const test = createTestDb();
  closes.push(test.close);
  const repository = new ConciergeBriefsRepository(test.db);
  const pool = { current: [candidate()] };
  const messages = new Map<string, string>();
  const turns: string[] = [];
  let beforePublish: () => void = () => {};
  let output: unknown = { items: [selected()] };
  let failAfterSend = false;
  let runtime: ConciergeBriefRuntime;
  const deliver = async (_chat: string, text: string, id: string) => {
    messages.set(id, text);
    return id;
  };
  runtime = new ConciergeBriefRuntime({
    repository,
    now: () => 200,
    mainChat: async () => "main",
    collect: async () => pool.current,
    deliver,
    messageExists: async (_chat, id) => messages.has(id),
    turn: async (_chat, prompt, id) => {
      turns.push(prompt);
      beforePublish();
      await runtime.publish(id, "main", output, async (text, messageId) => {
        await deliver("main", text, messageId);
        if (failAfterSend) throw new Error("crashed before ledger commit");
        return messageId;
      });
      return true;
    },
  });
  return {
    runtime,
    repository,
    pool,
    messages,
    turns,
    beforePublish: (fn: () => void) => {
      beforePublish = fn;
    },
    output: (value: unknown) => {
      output = value;
    },
    failAfterSend: () => {
      failAfterSend = true;
    },
  };
}

describe("Concierge brief runtime", () => {
  it("skips an empty pool before opening a model turn", async () => {
    const s = setup();
    s.pool.current = [];
    expect(await s.runtime.run(context)).toEqual({ items: 0, ran: false });
    expect(s.turns).toEqual([]);
    expect(s.messages.size).toBe(0);
  });
  it("publishes a selected fact once and records only the published id", async () => {
    const s = setup();
    s.pool.current.push(candidate("not-chosen"));
    expect(await s.runtime.run(context)).toEqual({ items: 1, ran: true });
    expect(s.messages.size).toBe(1);
    expect(await s.repository.told("guardian", new Date(0))).toEqual(new Set(['["mail","v1"]']));
    expect(await s.runtime.run(context)).toEqual({ items: 0, ran: false });
  });
  it("accepts an explicit zero-item choice without any user message", async () => {
    const s = setup();
    s.output({ items: [] });
    await s.runtime.run(context);
    expect(s.messages.size).toBe(0);
  });
  it("rechecks consent and resolution immediately before publication", async () => {
    const s = setup();
    s.beforePublish(() => {
      s.pool.current = [{ ...candidate(), allowed: false }];
    });
    await s.runtime.run(context);
    expect(s.messages.size).toBe(0);
    expect(await s.repository.told("guardian", new Date(0))).toEqual(new Set());
  });
  it("rejects injected candidate ids and more than six selected items", async () => {
    for (const output of [
      { items: [selected("invented")] },
      { items: Array.from({ length: 7 }, (_, i) => selected(String(i))) },
    ]) {
      const s = setup();
      s.output(output);
      await expect(s.runtime.run(context)).rejects.toThrow();
      expect(s.messages.size).toBe(0);
    }
  });
  it("recovers a sent message after a crash without sending it twice", async () => {
    const s = setup();
    s.failAfterSend();
    await expect(s.runtime.run(context)).rejects.toThrow("crashed");
    expect(s.messages.size).toBe(1);
    expect(await s.repository.told("guardian", new Date(0))).toEqual(new Set());
    await s.runtime.run(context);
    expect(s.messages.size).toBe(1);
    expect(s.turns).toHaveLength(1);
    expect(await s.repository.told("guardian", new Date(0))).toEqual(new Set(['["mail","v1"]']));
  });
  it("refuses a publication outside a code-bound brief turn", async () => {
    const s = setup();
    await expect(
      s.runtime.publish("invented", "main", { items: [] }, async () => "x"),
    ).rejects.toThrow("No brief");
  });
});

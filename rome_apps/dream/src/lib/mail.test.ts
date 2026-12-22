import { describe, expect, it, rs } from "@rstest/core";
import type { ActionResult } from "@rome-os/app-runtime";
import { type Mailbox, MailPull, mailWaits, readFrom } from "./mail.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const box: Mailbox = {
  connectionId: "c1",
  kind: "google",
  label: "Gmail",
  account: "me@x.io",
  working: true,
};
const item = (id: string) => ({ id, at: 1, title: "", summary: "", hints: { labels: [] } });
const ok = (data: unknown): ActionResult => ({ status: "ok", data });

function pullOf(answer: (args: { ids: string[] }, call: number) => ActionResult) {
  const asked: string[][] = [];
  const sleep = rs.fn(async (_ms: number) => {});
  const runAction = rs.fn(async (_name: string, args: Record<string, unknown>) => {
    asked.push(args.ids as string[]);
    return answer(args as { ids: string[] }, asked.length - 1);
  });
  return { mail: new MailPull({ runAction }, sleep), sleep, asked };
}
const waits = (sleep: { mock: { calls: number[][] } }) => sleep.mock.calls.map(([ms]) => ms);

describe("reading mail live", () => {
  it("reads in batches of 50, waits as long as core says, and goes on with what is left", async () => {
    const ids = Array.from({ length: 60 }, (_, index) => `m${index}`);
    const { mail, sleep, asked } = pullOf(({ ids: batch }, call) =>
      call === 0
        ? ok({ items: batch.slice(0, 20).map(item), left: batch.slice(20), waitMs: 700 })
        : ok({ items: batch.map(item), left: [] }),
    );
    expect((await mail.read(box, ids)).map(({ id }) => id)).toEqual(ids);
    expect(asked.map((batch) => batch.length)).toEqual([50, 40]);
    expect(waits(sleep)).toEqual([700]);
  });

  it("waits longer each time the mailbox refuses, and starts over once it reads again", async () => {
    const { mail, sleep } = pullOf(({ ids }, call) =>
      call === 2
        ? ok({ items: [item(ids[0] ?? "")], left: ids.slice(1), overLimit: true })
        : call === 4
          ? ok({ items: ids.map(item), left: [] })
          : ok({ items: [], left: ids, overLimit: true }),
    );
    expect(await mail.read(box, ["a", "b"])).toHaveLength(2);
    // 15 and 30 before the one it read, then 15 for the refusal after it, and 15 again.
    expect(waits(sleep)).toEqual([15_000, 30_000, 15_000, 15_000]);
  });

  it("gives up on a mailbox that stays busy", async () => {
    const { mail, sleep } = pullOf(({ ids }) => ok({ items: [], left: ids, waitMs: 900 }));
    await expect(mail.read(box, ["a"])).rejects.toThrow("at its request limit");
    // Short waits would use up the tries while new mail keeps coming.
    expect(waits(sleep)).toEqual([15_000, 30_000, 60_000, 120_000, 240_000]);
  });

  it("gives up after the last wait, and at once when another try cannot help", async () => {
    const failing = pullOf(() => ({ status: "error", error: "Gmail could not be read: HTTP 500" }));
    await expect(failing.mail.read(box, ["a"])).rejects.toThrow("HTTP 500");
    expect(waits(failing.sleep)).toEqual([15_000, 30_000, 60_000, 120_000, 240_000]);
    for (const error of ["not_working: reconnect", "Outlook could not be read: HTTP 403"]) {
      const lasting = pullOf(() => ({ status: "error", error }));
      await expect(lasting.mail.read(box, ["a"])).rejects.toThrow(error);
      expect(lasting.sleep).not.toHaveBeenCalled();
    }
  });
});

describe("whether mail waits for a dream", () => {
  it("looks in the other mailboxes when one cannot be read", async () => {
    const answers: Record<string, ActionResult> = {
      c1: { status: "error", error: "not_working: reconnect" },
      c2: ok({ refs: [{ id: "m1", state: [] }] }),
    };
    const runAction = async (name: string, args: Record<string, unknown>) =>
      name === "core:pull_sources"
        ? ok({ sources: [box, { ...box, connectionId: "c2" }] })
        : answers[String(args.connectionId)]!;
    const mail = new MailPull({ runAction });
    expect(await mailWaits(mail, { resumeFrom: () => null }, 50)).toBe(true);
    answers.c2 = ok({ refs: [] });
    expect(await mailWaits(mail, { resumeFrom: () => null }, 50)).toBe(false);
  });
});

describe("where a dream starts reading", () => {
  const now = 100 * DAY;
  const from = (resume: number | null, windowHours = 50) =>
    now -
    readFrom(
      { resumeFrom: () => (resume === null ? null : new Date(resume)) },
      box,
      windowHours,
      now,
    );

  it("reads the window, or back to the last mail a dream learned from, at most 14 days", () => {
    expect(from(null)).toBe(50 * HOUR);
    expect(from(now - 48 * HOUR)).toBe(50 * HOUR);
    expect(from(now - 5 * DAY)).toBe(5 * DAY);
    expect(from(now - 40 * DAY)).toBe(14 * DAY);
    expect(from(null, 30 * 24)).toBe(30 * DAY);
  });
});

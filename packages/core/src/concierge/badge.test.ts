import { describe, expect, it, rs } from "@rstest/core";
import type { SendOutcome, SystemNotifyContent } from "../instance/notify-client.js";

const logged = rs.fn();
rs.mock("../logger.js", () => ({
  createLogger: () => ({ info: logged, warn: logged, error: logged, debug: logged }),
}));

const { BADGE_SETTLE_MS, ConciergeBadge } = await import("./badge.js");

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

const GUARDIAN = "guardian";
const VISITOR = "visitor:acct-v";
const OK: SendOutcome = { kind: "ok", attempted: 1, sent: 1, failed: 0 };

/** A badge on a fake clock: `fire` runs the timers that are set. */
function badgeWith(
  options: { send?: (content: SystemNotifyContent) => Promise<SendOutcome> } = {},
) {
  const totals = new Map<string, number>([
    [GUARDIAN, 4],
    [VISITOR, 1],
  ]);
  const timers: Array<{ ms: number; fn: () => void }> = [];
  const sent: SystemNotifyContent[] = [];
  const counted: string[] = [];
  const badge = new ConciergeBadge({
    notify: {
      send: async (content) => {
        sent.push(content);
        return (await options.send?.(content)) ?? OK;
      },
    },
    total: async (owner) => {
      counted.push(owner);
      return totals.get(owner) ?? 0;
    },
    setTimer: (fn, ms) => timers.push({ ms, fn }),
  });
  const fire = async () => {
    await settle();
    for (const timer of timers.splice(0)) timer.fn();
    await settle();
  };
  return { badge, sent, counted, totals, timers, fire };
}

/** A promise and the function that settles it. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("ConciergeBadge", () => {
  it("pushes the owner's count alone once the settle time ends", async () => {
    const { badge, sent, timers, fire } = badgeWith();
    badge.changed(GUARDIAN);
    expect(timers.map((timer) => timer.ms)).toEqual([BADGE_SETTLE_MS]);
    expect(sent).toEqual([]);
    await fire();
    expect(sent).toEqual([{ badge: 4 }]);
  });

  it("names a visitor as the recipient", async () => {
    const { badge, sent, fire } = badgeWith();
    badge.changed(VISITOR);
    await fire();
    expect(sent).toEqual([{ badge: 1, recipient: "acct-v" }]);
  });

  it("merges changes within the settle time into one count", async () => {
    const { badge, sent, counted, timers, fire } = badgeWith();
    badge.changed(GUARDIAN);
    badge.changed(GUARDIAN);
    badge.changed(GUARDIAN);
    expect(timers).toHaveLength(1);
    await fire();
    expect(counted).toEqual([GUARDIAN]);
    expect(sent).toHaveLength(1);
  });

  it("sends the count again after each change, even when it is the same", async () => {
    const { badge, sent, fire } = badgeWith();
    badge.changed(GUARDIAN);
    await fire();
    badge.changed(GUARDIAN);
    await fire();
    expect(sent.map((content) => content.badge)).toEqual([4, 4]);
  });

  it("sends one push of a person at a time, each counted when its turn comes", async () => {
    const slow = deferred<SendOutcome>();
    const { badge, sent, totals, fire } = badgeWith();
    totals.set(GUARDIAN, 5);
    // An alert leaves with 5, and Rome Cloud is slow to take it.
    const alert = badge.withCount(GUARDIAN, async (count) => {
      sent.push({ body: "hi", badge: count });
      return await slow.promise;
    });
    await settle();
    // Read meanwhile: the count drops to 0, and its correction waits for the alert.
    totals.set(GUARDIAN, 0);
    badge.changed(GUARDIAN);
    await fire();
    expect(sent.map((content) => content.badge)).toEqual([5]);
    slow.resolve(OK);
    await alert;
    await settle();
    expect(sent.map((content) => content.badge)).toEqual([5, 0]);
  });

  it("goes on after a send that failed", async () => {
    let fail = true;
    const { badge, sent, fire } = badgeWith({
      send: async () => {
        if (fail) throw new Error("network");
        return OK;
      },
    });
    badge.changed(GUARDIAN);
    await fire();
    fail = false;
    badge.changed(GUARDIAN);
    await fire();
    expect(sent.map((content) => content.badge)).toEqual([4, 4]);
  });

  it("hands an alert no count when counting fails, and sends no count alone", async () => {
    const sent: SystemNotifyContent[] = [];
    const failing = new ConciergeBadge({
      notify: {
        send: async (content) => {
          sent.push(content);
          return OK;
        },
      },
      total: async () => {
        throw new Error("db");
      },
      setTimer: (fn) => fn(),
    });
    expect(await failing.withCount(GUARDIAN, async (count) => count)).toBeUndefined();
    failing.changed(GUARDIAN);
    await settle();
    expect(sent).toEqual([]);
  });
});

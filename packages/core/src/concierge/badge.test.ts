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

/** A badge on a fake clock: `fire` runs the timers that are set. */
function badgeWith(options: { outcome?: () => SendOutcome } = {}) {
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
        return options.outcome?.() ?? { kind: "ok", attempted: 1, sent: 1, failed: 0 };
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

  it("sends nothing when the count is the one last sent, by itself or an alert", async () => {
    const { badge, sent, totals, fire } = badgeWith();
    badge.changed(GUARDIAN);
    await fire();
    badge.changed(GUARDIAN);
    await fire();
    expect(sent).toHaveLength(1);
    totals.set(GUARDIAN, 6);
    badge.delivered(GUARDIAN, 6);
    badge.changed(GUARDIAN);
    await fire();
    expect(sent).toHaveLength(1);
    totals.set(GUARDIAN, 0);
    badge.changed(GUARDIAN);
    await fire();
    expect(sent.map((content) => content.badge)).toEqual([4, 0]);
  });

  it("sends the count again after Rome Cloud did not take it", async () => {
    let outcome: SendOutcome = { kind: "outcome_unknown" };
    const { badge, sent, fire } = badgeWith({ outcome: () => outcome });
    badge.changed(GUARDIAN);
    await fire();
    outcome = { kind: "ok", attempted: 1, sent: 1, failed: 0 };
    badge.changed(GUARDIAN);
    await fire();
    expect(sent.map((content) => content.badge)).toEqual([4, 4]);
  });

  it("counts for an alert as the alert asks", async () => {
    const { badge } = badgeWith();
    expect(await badge.forAlert(VISITOR)).toBe(1);
  });
});

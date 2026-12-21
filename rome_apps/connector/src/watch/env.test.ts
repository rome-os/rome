import type { AppActionRuntimeDeps } from "@rome-os/app-runtime";
import { afterEach, describe, expect, it } from "@rstest/core";
import { ensureComposioDepositSecret } from "../shared.js";
import { fakeCoreComposio } from "../testing/core-composio.js";
import { connectorDb } from "../testing/db.js";
import { CALENDAR_STARTING_SOON } from "./adapters/googlecalendar/index.js";
import { liveWatchEnv } from "./env.js";

const RELAY = "https://relay.example/h/mbox.sig";
const calendar = { toolkit: "googlecalendar", label: "Google Calendar" };

let close = () => {};
afterEach(() => close());

function env(
  accounts: () => unknown = () => ({
    ready: true,
    accounts: [{ toolkit: "googlecalendar", status: "ACTIVE" }],
  }),
) {
  const opened = connectorDb();
  close = opened.close;
  const mailboxes: Record<string, unknown>[] = [];
  const runAction = fakeCoreComposio({
    accounts,
    // The calendar trigger is armed already.
    triggers: () => ({
      triggers: [
        {
          trigger: "ti_1",
          slug: CALENDAR_STARTING_SOON.slug,
          toolkit: "googlecalendar",
          config: CALENDAR_STARTING_SOON.config,
          updatedAt: "2026-12-21T00:00:00Z",
        },
      ],
    }),
    mailbox: (args) => {
      mailboxes.push(args);
      return { ok: true };
    },
  });
  const deps = {
    appContext: {
      db: opened.db,
      runAction,
      repositories: { settings: { get: async () => ({ depositUrl: RELAY }) } },
    },
  } as unknown as AppActionRuntimeDeps;
  return { watch: liveWatchEnv(deps), mailboxes, db: opened.db };
}

describe("arming Composio triggers", () => {
  it("gives Rome Cloud the mailbox again even when every trigger is armed", async () => {
    const { watch, mailboxes, db } = env();
    expect(await watch.composio.ensureTriggers(calendar, [CALENDAR_STARTING_SOON], false)).toEqual({
      ok: true,
      subscription: "existing",
    });
    expect(mailboxes).toEqual([
      {
        op: "mailbox",
        depositUrl: `${RELAY}/apps/connector/composio`,
        depositSecret: await ensureComposioDepositSecret({ db }),
      },
    ]);
  });

  it("says why the accounts could not be read, not that none is connected", async () => {
    const { watch } = env(() => ({
      ready: false,
      reason: "This Rome is not linked to Rome Cloud.",
    }));
    expect(await watch.composio.ensureTriggers(calendar, [CALENDAR_STARTING_SOON], true)).toEqual({
      ok: false,
      error: "This Rome is not linked to Rome Cloud.",
    });
  });

  it("changes nothing on a check", async () => {
    const { watch, mailboxes } = env();
    expect(await watch.composio.ensureTriggers(calendar, [CALENDAR_STARTING_SOON], true)).toEqual({
      ok: true,
      subscription: "active",
    });
    expect(mailboxes).toEqual([]);
  });
});

describe("the deposit secret", () => {
  it("is one secret when two first subscriptions race for it", async () => {
    const { db } = env();
    const [a, b] = await Promise.all([
      ensureComposioDepositSecret({ db }),
      ensureComposioDepositSecret({ db }),
    ]);
    expect(a).toBe(b);
    expect(await ensureComposioDepositSecret({ db })).toBe(a);
  });
});

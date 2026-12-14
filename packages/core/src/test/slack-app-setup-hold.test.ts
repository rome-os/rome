// A Slack setup holds Slack frames in the instance's mailbox while it waits
// for the guardian's approval, and only for as long as it lives: an abandoned
// setup lets go, so its frames leave. Other requests never wait behind them.

import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { makeSlackAppSetup } from "../connections/integrations/slack-app.js";
import { SLACK_DEPOSIT_HEADER, isSlackFrame } from "../connections/kinds/slack-app/deposit.js";
import { deliverSlackFrame, SlackSetupHolds } from "../connections/kinds/slack-app/drain.js";
import type { SlackAppCloud } from "../connections/kinds/slack-app/rome-cloud.js";
import { MailboxRequestsRepository } from "../db/repositories/mailbox-requests.js";
import { MailboxDelivery } from "../relay/delivery.js";
import { statusReceiver } from "../relay/status-receiver.js";
import { createTestDb, type TestDb } from "./db.js";

async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const neverApproved: SlackAppCloud = {
  connect: async () => ({ depositKey: "key-1", workspaces: [] }),
  disconnect: async () => {},
  workspaces: async () => [],
  installUrl: async () => "https://slack.com/oauth/v2/authorize?client_id=1",
  accountLinkUrl: async () => "https://slack.com/openid/connect/authorize",
};

const ctx = {
  step: <T>(_label: string, fn: (signal: AbortSignal) => Promise<T>) =>
    fn(new AbortController().signal),
  signal: new AbortController().signal,
};

const interact = {
  prompt: async () => ({}),
  show: () => {},
  redirect: async () => ({}),
};

describe("a Slack setup's hold on the mailbox", () => {
  let testDb: TestDb;

  beforeEach(() => {
    testDb = createTestDb();
  });

  afterEach(() => {
    testDb.close();
  });

  it("holds Slack frames until a setup the guardian never approves runs out of time, and never a webhook", async () => {
    const holds = new SlackSetupHolds();
    const registry = { find: () => [], ingest: async () => null };
    const store = new MailboxRequestsRepository(testDb.db);
    const webhooks: string[] = [];
    let now = 1_000_000;
    const mailbox = new MailboxDelivery({
      store,
      now: () => now,
      ownerOfUnnamed: (headers) =>
        isSlackFrame(Object.fromEntries(headers)) ? { kind: "slack_app" } : { app: "connector" },
      receiverOf: (owner) =>
        "app" in owner
          ? statusReceiver(async (request) => {
              webhooks.push(request.id);
              return { status: 200 };
            })
          : statusReceiver((request) =>
              deliverSlackFrame(
                registry,
                { headers: Object.fromEntries(request.headers), body: request.body },
                holds,
              ),
            ),
    });
    let setupEnded = false;
    const setup = makeSlackAppSetup({
      cloud: neverApproved,
      depositUrl: async () => "https://relay.example/h/a.b",
      approval: { pollMs: 5, limitMs: 300 },
      holdSlackFrames: () => holds.hold(),
    })(interact, ctx).catch(() => {
      setupEnded = true;
    });
    await waitFor(() => holds.any);

    const posted = (seq: number, headers: Record<string, string>) => ({
      seq,
      receivedAt: 0,
      path: "/h/mailbox",
      method: "POST",
      headers,
      body: new TextEncoder().encode("{}"),
    });
    mailbox.keep("mailbox", posted(1, { [SLACK_DEPOSIT_HEADER]: "1" }));
    mailbox.keep("mailbox", posted(2, { "content-type": "application/json" }));
    await mailbox.deliverDue();

    // While the setup waits, the Slack frame is held; the webhook is not.
    expect(webhooks).toEqual(["mailbox:2"]);
    expect(store.count()).toBe(1);

    await setup;
    expect(setupEnded).toBe(true);
    expect(holds.any).toBe(false);
    // The Slack frame no connection will take leaves.
    now += 60_000;
    await mailbox.deliverDue();
    expect(store.count()).toBe(0);
    await mailbox.stop();
  }, 20_000);
});

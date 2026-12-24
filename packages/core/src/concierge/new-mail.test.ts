import { Effect } from "effect";
import { describe, expect, it } from "@rstest/core";
import { MAILBOXES, NewMail, newMailOf } from "./new-mail.js";

const [GMAIL] = MAILBOXES;

/** Two Gmail mailboxes, of which the second is in `state`. */
function setup(state: "working" | "needs_reconnect" = "working") {
  const accounts = [
    {
      service: "gmail",
      account: "me@work.example",
      state: "working" as "working" | "needs_reconnect",
    },
    { service: "gmail", account: "me@home.example", state },
  ];
  const subscribed = new Set<string>();
  /** What a mailbox says, where that is not its account. */
  const addresses: Record<string, string | Promise<string>> = {};
  const held = accounts.map(({ account }, i) => ({
    connectionId: `c${i + 1}`,
    kind: "google",
    account,
  }));
  const newMail = new NewMail({
    connections: {
      list: () => accounts,
      subscribe: (id) => Effect.sync(() => void subscribed.add(id)),
    },
    subscribed: (id) => subscribed.has(id),
    held: { all: () => held as never },
    mailboxes: {
      all: () =>
        accounts.map(({ account, state }, i) => ({
          id: `c${i + 1}`,
          connectionKind: "google",
          act:
            state === "working"
              ? { pull: { address: async () => addresses[`c${i + 1}`] ?? account } }
              : undefined,
        })),
      getDescriptor: () => ({ adapter: { pulls: { granted: () => true } } }),
      grantOf: async () => ({ profile: { scopes: [] } }),
    } as never,
    relayUrl: async () => "https://relay.test",
  });
  return { newMail, subscribed, accounts, addresses };
}

describe("new mail of two mailboxes of one service", () => {
  it("is subscribed to for the account an event wait names", async () => {
    const { newMail, subscribed, accounts } = setup();
    const ask = (account: string | undefined, dryRun: boolean) =>
      newMail.ensure(GMAIL!, { ...(account ? { account } : {}), dryRun });
    expect(await ask("Me@Home.example", false)).toEqual({ ok: true, subscription: "created" });
    expect([...subscribed]).toEqual([newMailOf(accounts[1]!).id]);
    expect(await ask("me@home.example", true)).toEqual({ ok: true, subscription: "active" });
    expect(await ask("me@work.example", true)).toEqual({ ok: true, subscription: "inactive" });
    // Asked for no account, as the event catalog does, it answers for all of them.
    expect(await ask(undefined, true)).toEqual({ ok: true, subscription: "inactive" });
    expect(await ask(undefined, false)).toMatchObject({
      error: expect.stringContaining("me@work.example, me@home.example"),
    });
    expect(subscribed.size).toBe(1);
  });

  it("refuses a name that two have, also when only asked whether it could", async () => {
    const { newMail, subscribed, accounts } = setup();
    for (const each of accounts) each.account = "Mei";
    for (const dryRun of [true, false])
      expect(await newMail.ensure(GMAIL!, { account: "Mei", dryRun })).toMatchObject({ ok: false });
    expect(subscribed.size).toBe(0);
  });

  it("gives a mailbox the address it says now, and the last one while it cannot say", async () => {
    const { newMail, accounts, addresses } = setup();
    const [work] = newMail.sources();
    await work!.status();
    addresses.c1 = "me@new.example";
    expect(await work!.status()).toEqual({ status: "ready", account: "me@new.example" });
    accounts[0]!.state = "needs_reconnect";
    expect(await work!.status()).toMatchObject({ status: "not_connected" });
    expect(newMail.sources()[0]!.address).toBe("me@new.example");
  });

  it("keeps the address asked for last when an earlier answer comes after it", async () => {
    const { newMail, accounts, addresses } = setup();
    const [work] = newMail.sources();
    let answer = (_address: string) => {};
    addresses.c1 = new Promise((resolve) => (answer = resolve));
    const earlier = work!.status();
    // It is asked once its connection is read.
    await new Promise((resolve) => setTimeout(resolve));
    addresses.c1 = "me@new.example";
    await work!.status();
    answer("me@work.example");
    await earlier;
    accounts[0]!.state = "needs_reconnect";
    expect(newMail.sources()[0]!.address).toBe("me@new.example");
  });

  it("goes on for one while the other needs reconnecting, which is named", async () => {
    const { newMail } = setup("needs_reconnect");
    expect(
      await newMail.ensure(GMAIL!, { account: "me@work.example", dryRun: false }),
    ).toMatchObject({ ok: true });
    expect(
      await newMail.ensure(GMAIL!, { account: "me@home.example", dryRun: false }),
    ).toMatchObject({ error: expect.stringContaining("Gmail (me@home.example)") });
    // The one that works answers for the service where no account is named.
    expect(await newMail.ensure(GMAIL!, { dryRun: true })).toMatchObject({ ok: true });
    const [work, home, outlook] = newMail.sources();
    expect(await work!.status()).toEqual({ status: "ready", account: "me@work.example" });
    expect(home!.address).toBe("me@home.example");
    expect(await home!.status()).toMatchObject({ status: "not_connected" });
    expect(outlook).not.toHaveProperty("connectionId");
  });
});

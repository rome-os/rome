import { describe, expect, it } from "@rstest/core";
import type { ListenHandler, Source } from "../connections/connection-layer/connections.js";
import { type FollowedMailbox, NewMail } from "./new-mail.js";

/** Two Gmail mailboxes and what is listened to of them. */
function setup(...followed: FollowedMailbox[]) {
  const accounts = [
    { account: "me@work.example", working: true },
    { account: "me@home.example", working: true },
  ];
  const listeners = new Set<{ source: Source; on: ListenHandler }>();
  /** What a mailbox says, where that is not its account. */
  const addresses: Record<string, string | Promise<string>> = {};
  const world = {
    followed: async () => followed as readonly FollowedMailbox[],
    /** The connections whose service sends their mail already. */
    watched: [] as string[],
  };
  const newMail = new NewMail({
    connections: {
      listen: (source, on) => {
        const listener = { source, on };
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    },
    followed: () => world.followed(),
    watched: (id) => world.watched.includes(id),
    held: {
      all: () =>
        accounts.map(({ account }, i) => ({
          connectionId: `c${i + 1}`,
          kind: "google",
          service: "gmail",
          account,
        })) as never,
    },
    mailboxes: {
      all: () =>
        accounts.map(({ account, working }, i) => ({
          id: `c${i + 1}`,
          connectionKind: "google",
          act: working
            ? { pull: { address: async () => addresses[`c${i + 1}`] ?? account } }
            : undefined,
        })),
      getDescriptor: () => ({ adapter: { pulls: { granted: () => true } } }),
      grantOf: async () => ({ profile: { scopes: [] } }),
    } as never,
    relayUrl: async () => "https://relay.test",
  });
  return {
    newMail,
    accounts,
    addresses,
    listeners,
    world,
    heard: () => [...listeners].map(({ source }) => source.account),
  };
}

describe("the mailboxes it listens to", () => {
  it("are the followed ones, whether they work or not", async () => {
    const { newMail, heard, listeners, accounts } = setup({
      source: "google",
      target: "Me@Work.example",
    });
    accounts[0]!.working = false;
    expect(heard()).toEqual([]);
    await newMail.start();
    expect([...listeners].map(({ source }) => source)).toEqual([
      { service: "gmail", account: "me@work.example", event: "new_message", args: {} },
    ]);
  });

  it("change with the follows, each listened to once", async () => {
    const { newMail, heard, world } = setup();
    await newMail.start();
    expect(heard()).toEqual([]);
    const work = { source: "google", target: "me@work.example" };
    world.followed = async () => [work, work, { source: "microsoft", target: "me@home.example" }];
    await newMail.followsChanged();
    await newMail.followsChanged();
    expect(heard()).toEqual(["me@work.example"]);
    world.followed = async () => [{ source: "google" }];
    await newMail.followsChanged();
    expect(heard()).toEqual(["me@work.example", "me@home.example"]);
    world.followed = async () => [];
    await newMail.followsChanged();
    expect(heard()).toEqual([]);
  });

  it("are those of the follows read last, when an earlier read ends after it", async () => {
    const { newMail, heard, world } = setup();
    let answer = (_followed: FollowedMailbox[]) => {};
    world.followed = () => new Promise((resolve) => (answer = resolve));
    const earlier = newMail.followsChanged();
    world.followed = async () => [{ source: "google", target: "me@home.example" }];
    await newMail.followsChanged();
    answer([]);
    await earlier;
    expect(heard()).toEqual(["me@home.example"]);
  });

  it("follow an account that gets another name, and leave a mailbox that is gone", async () => {
    const { newMail, heard, accounts } = setup({ source: "google" });
    await newMail.start();
    accounts[0]!.account = "Mei";
    newMail.changed();
    expect(heard().sort()).toEqual(["Mei", "me@home.example"]);
    accounts.pop();
    newMail.changed();
    expect(heard()).toEqual(["Mei"]);
  });

  it("are all it can be, until each says its address, when no account has the followed one", async () => {
    const { newMail, heard, addresses, world } = setup({
      source: "google",
      target: "me@alias.example",
    });
    world.watched = ["c1"];
    addresses.c2 = "Me@alias.example";
    await newMail.start();
    expect(heard()).toEqual(["me@work.example", "me@home.example"]);
    for (const source of newMail.sources()) await source.status();
    expect(heard()).toEqual(["me@home.example"]);
  });
});

it("keeps a watch it has until that mailbox says its address, also when another has the name", async () => {
  const { newMail, heard, addresses, world } = setup({
    source: "google",
    target: "me@work.example",
  });
  // The first account is named as the second mailbox's address.
  addresses.c1 = "me@old.example";
  addresses.c2 = "me@work.example";
  world.watched = ["c2"];
  await newMail.start();
  expect(heard()).toContain("me@home.example");
  for (const source of newMail.sources()) await source.status();
  expect(heard()).toEqual(["me@home.example"]);
});

describe("the address of a mailbox", () => {
  it("is what it says now, and the last one while it cannot say", async () => {
    const { newMail, accounts, addresses } = setup();
    const [work] = newMail.sources();
    await work!.status();
    addresses.c1 = "me@new.example";
    expect(await work!.status()).toEqual({ status: "ready", account: "me@new.example" });
    accounts[0]!.working = false;
    expect(await work!.status()).toMatchObject({ status: "not_connected" });
    expect(newMail.sources()[0]!.address).toBe("me@new.example");
  });

  it("is the one asked for last when an earlier answer comes after it", async () => {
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
    accounts[0]!.working = false;
    expect(newMail.sources()[0]!.address).toBe("me@new.example");
  });

  it("is known of one while the other needs reconnecting", async () => {
    const { newMail, accounts } = setup();
    accounts[1]!.working = false;
    const [work, home, outlook] = newMail.sources();
    expect(await work!.status()).toEqual({ status: "ready", account: "me@work.example" });
    expect(home!.address).toBe("me@home.example");
    expect(await home!.status()).toMatchObject({
      status: "not_connected",
      reason: expect.stringContaining("Gmail (me@home.example)") as string,
    });
    expect(outlook).not.toHaveProperty("connectionId");
  });
});

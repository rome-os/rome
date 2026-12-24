import type { Account, ChatId } from "@rome-os/app-runtime";
import { describe, expect, it } from "@rstest/core";
import { Effect } from "effect";
import { fakeRegistry, messagingOver } from "../../test/fake-connections.js";
import { settled } from "../actor/messaging-client.js";
import { AccountNotConnected, CredentialRejected } from "../errors.js";
import { ConnectionRegistry } from "../registry.js";
import { createTestDb } from "../../test/db.js";
import { DrizzleConnectionsRepository } from "../repository-db.js";
import { makeInboundMessage, makePasteTalk } from "../test-fixtures.js";

const CHAT = "chat-1" as ChatId;

/** Two accounts of one app, each with a client that notes what it is asked. */
function twoAccounts() {
  const asked: string[] = [];
  const down = new Set<string>();
  const client = (id: string) => ({
    send: async (chatId: ChatId, message: { text: string }) => {
      asked.push(`${id} sends ${message.text}`);
      return { messageId: "sent", chatId };
    },
    reactions: {
      add: async (_chatId: ChatId, messageId: string, emoji: string) =>
        void asked.push(`${id} adds ${emoji} to ${messageId}`),
      remove: async () => {},
    },
  });
  const accounts: Record<string, Account> = {
    c1: { platform: "fake", id: "A" },
    c2: { platform: "fake", id: "B" },
  };
  const registry = fakeRegistry(
    ["c1", "c2"].map((id) => ({
      id,
      connectionKind: "fake",
      link: "own_account" as const,
      client: client(accounts[id]!.id),
      works: () => !down.has(id),
    })),
  );
  const messaging = messagingOver(registry, (id) => accounts[id] ?? null);
  return { messaging, registry, asked, down, a: accounts.c1!, b: accounts.c2! };
}

describe("Messaging", () => {
  it("gives each message with the account it reached, and whether Rome listens in its space", async () => {
    const { messaging, registry, a, b } = twoAccounts();
    const heard: unknown[] = [];
    messaging.start((message, on, listening) =>
      Effect.sync(() => void heard.push([message.id, on, listening])),
    );
    await registry.receive("c2", makeInboundMessage({ id: "m1" }));
    await registry.receive("c1", makeInboundMessage({ id: "m2" }));
    await Effect.runPromise(messaging.setListening({ account: b, id: b.id }, false));
    await registry.receive("c2", makeInboundMessage({ id: "m3" }));
    await registry.receive("c1", makeInboundMessage({ id: "m4" }));
    expect(heard).toEqual([
      ["m1", b, true],
      ["m2", a, true],
      ["m3", b, false],
      ["m4", a, true],
    ]);
  });

  it("sends as the account it is told, and as no other while that one is down", async () => {
    const { messaging, asked, down, b } = twoAccounts();
    await expect(settled(messaging.send(b, CHAT, { text: "hi" }))).resolves.toMatchObject({
      messageId: "sent",
    });
    down.add("c2");
    for (const from of [b, { platform: "fake", id: "nobody" }]) {
      await expect(settled(messaging.send(from, CHAT, { text: "again" }))).rejects.toBeInstanceOf(
        AccountNotConnected,
      );
    }
    expect(asked).toEqual(["B sends hi"]);
  });

  it("has the features of the app, the same while the account is down", async () => {
    const { messaging, asked, down, a } = twoAccounts();
    expect(messaging.feature(a, "typing")).toBeNull();
    down.add("c1");
    expect(messaging.feature(a, "typing")).toBeNull();
    const reactions = messaging.feature(a, "reactions")!;
    await expect(settled(reactions.add(CHAT, "m1", "👍"))).rejects.toBeInstanceOf(
      AccountNotConnected,
    );
    // The same feature works again once the account does.
    down.clear();
    await settled(reactions.add(CHAT, "m1", "👍"));
    expect(asked).toEqual(["A adds 👍 to m1"]);
  });

  it("marks an account's sign-in broken when a feature is refused for it", async () => {
    const registry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(createTestDb().db),
    });
    const fx = makePasteTalk({ features: ["chats"] });
    registry.register(fx.descriptor);
    const connection = await registry.connect("fake-telegram");
    const messaging = messagingOver(registry);
    const chats = messaging.feature(messaging.accountOf(connection), "chats")!;
    await registry.giveGrant("fake-telegram", connection.id, "bot", fx.validCredential());
    fx.talkerFactory.instances.at(-1)!.chats = {
      list: () => Effect.fail(new CredentialRejected({ grant: "bot" })),
    };
    await expect(settled(chats.list({ limit: 1 }))).rejects.toBeInstanceOf(CredentialRejected);
    await expect.poll(() => connection.state()).toBe("broken");
    await expect(settled(chats.list({ limit: 1 }))).rejects.toBeInstanceOf(AccountNotConnected);
  });
});

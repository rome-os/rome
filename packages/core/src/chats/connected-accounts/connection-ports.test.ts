import { Effect } from "effect";
import { describe, expect, it } from "@rstest/core";
import type { ChannelMessage, ChatId } from "@rome-os/app-runtime";
import {
  connectionPorts,
  recordedChannelOf,
  type ConnectionPortsDeps,
} from "./connection-ports.js";
import { ConnectionRegistry } from "../../connections/registry.js";
import { DrizzleConnectionsRepository } from "../../connections/repository-db.js";
import type * as connections from "../../connections/messaging/message.js";
import { legacyMessage, makePasteTalk } from "../../connections/test-fixtures.js";
import { createTestDb, kindChannelOf } from "../../test/db.js";
import { portsOver, fakeRegistry } from "../../test/fake-connections.js";
import { AccountNotConnected } from "../../connections/index.js";

const HOUR = 3_600_000;

function said(id: string, chatId: string, hoursAgo: number, text = id): connections.Message {
  return legacyMessage({
    messageId: id,
    chatId: chatId as ChatId,
    senderId: "7",
    senderDisplayName: "Chat",
    text,
    attachments: [],
    timestamp: new Date(Date.now() - hoursAgo * HOUR),
    thread: { kind: chatId === "group-1" ? "group" : "dm" },
  });
}

describe("connection-backed send, across epochs", () => {
  it("keeps a held direct port on whichever talker is live", async () => {
    const registry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(createTestDb().db),
    });
    const fx = makePasteTalk({ features: ["directChats"] });
    registry.register(fx.descriptor, fx);
    const connection = await registry.connect("fake-telegram");
    const offerDirect = (answer: string) => {
      const talker = fx.talkerFactory.instances.at(-1);
      if (!talker) throw new Error("talker not built");
      talker.directChats = { find: () => Effect.succeed(answer as ChatId) };
    };
    await registry.giveGrant(connection.connectionKind, connection.id, {
      credential: fx.validCredential(),
    });
    offerDirect("first");
    const direct = connectionPorts(portsOver(registry), "fake-telegram")?.send?.direct;
    if (!direct) throw new Error("the talker offers direct messaging");
    await expect(direct.chatFor("7")).resolves.toBe("first");
    await expect(direct.conversationFor("7")).resolves.toBe("first");

    await registry.giveGrant(connection.connectionKind, connection.id, {
      credential: fx.validCredential(),
    });
    offerDirect("second");
    await expect(direct.chatFor("7")).resolves.toBe("second");
  });

  it("answers a direct lookup taken while talk is locked as not connected, and again once it unlocks", async () => {
    const registry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(createTestDb().db),
    });
    const fx = makePasteTalk({ features: ["directChats"] });
    registry.register(fx.descriptor, fx);
    const connection = await registry.connect("fake-telegram");

    const direct = connectionPorts(portsOver(registry), "fake-telegram")?.send?.direct;
    expect(direct).not.toBeNull();
    await expect(direct!.chatFor("7")).rejects.toBeInstanceOf(AccountNotConnected);

    await registry.giveGrant(connection.connectionKind, connection.id, {
      credential: fx.validCredential(),
    });
    const talker = fx.talkerFactory.instances.at(-1);
    if (!talker) throw new Error("talker not built");
    talker.directChats = { find: () => Effect.succeed("after-unlock" as ChatId) };
    await expect(direct!.chatFor("7")).resolves.toBe("after-unlock");
  });
});

describe("connection ports for a service's later channels", () => {
  it("hears and sends on each channel through its own Connection", async () => {
    const { db } = createTestDb();
    const registry = new ConnectionRegistry({ repository: new DrizzleConnectionsRepository(db) });
    const fx = makePasteTalk();
    registry.register(fx.descriptor, fx);
    const first = await registry.connect("fake-telegram");
    const second = await registry.connectAnother("fake-telegram");
    const names = new Map([
      [first.id, "fake-telegram"],
      [second.id, "fake-telegram-2"],
    ]);
    // Only the second has reported the account it reaches.
    const account = { platform: "telegram", id: "8123" };
    const deps = portsOver(
      registry,
      (connection) => names.get(connection.id) ?? connection.connectionKind,
      (connectionId) => (connectionId === second.id ? account : null),
    );
    const ports = {
      first: connectionPorts(deps, "fake-telegram"),
      second: connectionPorts(deps, "fake-telegram", "fake-telegram-2"),
    };
    const heard: Array<{ channel: string; account?: unknown; connectionId: string }> = [];
    for (const port of Object.values(ports)) {
      port?.inbound?.subscribe(async (event) => {
        const { channel, account } = event.message;
        heard.push({
          channel,
          ...(account ? { account } : {}),
          connectionId: event.ref.connectionId,
        });
      });
    }
    await registry.giveGrant(first.connectionKind, first.id, { credential: fx.validCredential() });
    const firstTalker = fx.talkerFactory.instances.at(-1)!;
    await registry.giveGrant(second.connectionKind, second.id, {
      credential: fx.validCredential(),
    });
    const secondTalker = fx.talkerFactory.instances.at(-1)!;

    secondTalker.state.deliver?.(said("m1", "dm-1", 0));
    firstTalker.state.deliver?.(said("m2", "dm-1", 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(heard).toEqual([
      { channel: "fake-telegram-2", account, connectionId: second.id },
      { channel: "fake-telegram", connectionId: first.id },
    ]);

    await ports.second?.send?.send("dm-1" as ChatId, { text: "hi" });
    expect(secondTalker.state.sends).toHaveLength(1);
    expect(firstTalker.state.sends).toHaveLength(0);
  });
});

describe("what a sender called themselves", () => {
  it("is heard for every inbound message, named by the channel and account it arrived on", async () => {
    const { db } = createTestDb();
    const registry = new ConnectionRegistry({ repository: new DrizzleConnectionsRepository(db) });
    const fx = makePasteTalk();
    registry.register(fx.descriptor, fx);
    const connection = await registry.connect("fake-telegram");
    const account = { platform: "telegram", id: "8123" };
    const heard: ChannelMessage[] = [];
    const ports = connectionPorts(
      {
        ...portsOver(registry, undefined, () => account),
        heard: (message) => heard.push(message),
      },
      "fake-telegram",
    );
    const answered: string[] = [];
    ports?.inbound?.subscribe(async (event) => {
      answered.push(event.message.messageId);
    });
    await registry.giveGrant(connection.connectionKind, connection.id, {
      credential: fx.validCredential(),
    });
    const talker = fx.talkerFactory.instances.at(-1)!;

    talker.state.deliver?.(said("m1", "dm-1", 0));
    // Nothing to answer, but it still says who sent it.
    talker.state.deliver?.(said("m2", "dm-1", 0, ""));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(
      heard.map(({ messageId, channel, account, senderDisplayName }) => ({
        messageId,
        channel,
        account,
        senderDisplayName,
      })),
    ).toEqual([
      { messageId: "m1", channel: "fake-telegram", account, senderDisplayName: "Chat" },
      { messageId: "m2", channel: "fake-telegram", account, senderDisplayName: "Chat" },
    ]);
    expect(answered).toEqual(["m1"]);
  });
});

describe("a Connection with no channel record", () => {
  it("backs no channel, not even its service's first", async () => {
    const { db } = createTestDb();
    const registry = new ConnectionRegistry({ repository: new DrizzleConnectionsRepository(db) });
    const fx = makePasteTalk();
    registry.register(fx.descriptor, fx);
    // The service's only Connection, so nothing else could back the channel.
    const unrecorded = await registry.connect("fake-telegram");
    const deps = portsOver(
      registry,
      recordedChannelOf({ idOf: () => null }, () => true),
    );
    const ports = connectionPorts(deps, "fake-telegram")!;
    const heard: string[] = [];
    ports.inbound!.subscribe(async (event) => {
      heard.push(event.ref.connectionId);
    });
    await registry.giveGrant(unrecorded.connectionKind, unrecorded.id, {
      credential: fx.validCredential(),
    });
    const talker = fx.talkerFactory.instances.at(-1)!;

    talker.state.deliver!(said("m1", "dm-1", 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(heard).toEqual([]);
    await expect(ports.send!.send("dm-1" as ChatId, { text: "hi" })).rejects.toBeInstanceOf(
      AccountNotConnected,
    );
    expect(talker.state.sends).toHaveLength(0);
    for (const lookup of [ports.send!.direct!.chatFor, ports.send!.direct!.conversationFor]) {
      await expect(lookup("7")).rejects.toBeInstanceOf(AccountNotConnected);
    }
  });
});

describe("send port", () => {
  /**
   * A Connection whose talker sends. Its first send waits to be released, so
   * a test can see whether the second send starts before the first ends.
   */
  function portsFor() {
    const sent: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const live = { talker: true };
    const talker = {
      async send(_conversation: string, message: { text?: string }) {
        sent.push(`start ${message.text}`);
        if (message.text === "first") await gate;
        sent.push(`end ${message.text}`);
        return { chatId: "chat-1" };
      },
    };
    const registry = fakeRegistry([
      { id: "conn-1", connectionKind: "telegram", client: talker, works: () => live.talker },
    ]);
    const deps = portsOver(registry);
    return { send: connectionPorts(deps, "telegram")!.send!, sent, release, live };
  }

  const chat = "chat-1" as ChatId;
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  it("sends at once, without waiting on an earlier send", async () => {
    const { send, sent, release } = portsFor();
    const first = send.send(chat, { text: "first" });
    const second = send.send(chat, { text: "second" });
    await tick();
    expect(sent).toEqual(["start first", "start second", "end second"]);
    release();
    await Promise.all([first, second]);
  });

  it("refuses a send while talk is locked as not connected", async () => {
    const { send, live } = portsFor();
    live.talker = false;
    await expect(send.send(chat, { text: "hi" })).rejects.toBeInstanceOf(AccountNotConnected);
  });
});

describe("private messages port", () => {
  /** A channel of an app that sends private messages, or does not, noting each
   *  one its client is asked to send. */
  function portsFor({ connected = true, privately = true } = {}) {
    const sent: unknown[][] = [];
    const live = { talker: true };
    const privateReplies = {
      async send(...args: unknown[]) {
        sent.push(args);
      },
    };
    const registry = fakeRegistry([
      {
        id: "conn-1",
        connectionKind: "slack-app",
        client: privately ? { privateReplies } : {},
        works: () => live.talker,
      },
    ]);
    const deps = portsOver(connected ? registry : { ...registry, all: () => [], find: () => [] });
    const send = () => connectionPorts(deps, "slack-app")!.send!;
    return { send, sent, live };
  }

  const chat = "C1" as ChatId;

  it("rejects as not connected while no Connection backs the channel", async () => {
    const { send } = portsFor({ connected: false });
    const privately = send().privately;
    expect(privately).not.toBeNull();
    await expect(privately!.sendOnlyTo(chat, "U1", "Sign in here")).rejects.toBeInstanceOf(
      AccountNotConnected,
    );
  });

  it("is null for an app that sends no private messages", () => {
    const { send } = portsFor({ privately: false });
    expect(send().privately).toBeNull();
  });

  it("stands while talk is locked, and sends on whichever talker is live when called", async () => {
    const { send, sent, live } = portsFor();
    live.talker = false;
    const privately = send().privately;
    expect(privately).not.toBeNull();
    await expect(privately!.sendOnlyTo(chat, "U1", "Sign in here")).rejects.toBeInstanceOf(
      AccountNotConnected,
    );

    live.talker = true;
    await privately!.sendOnlyTo(chat, "U1", "Sign in here", { replyToMessageId: "1.0" });
    expect(sent).toEqual([[chat, "U1", { text: "Sign in here", replyToMessageId: "1.0" }]]);
  });

  it("refuses blank text as an empty message, and sends nothing", async () => {
    const { send, sent } = portsFor();
    await expect(send().privately!.sendOnlyTo(chat, "U1", "  \n ")).rejects.toMatchObject({
      reason: "empty",
    });
    expect(sent).toEqual([]);
  });
});

describe("messages port", () => {
  /** A Connection whose talker reads its chat history live, and records each
   *  read it is asked for. */
  function portsFor(reads: boolean) {
    const asked: unknown[] = [];
    const live = { talker: true };
    const history = {
      async read(chatId: string, read: unknown) {
        asked.push({ chatId, ...(read as object) });
        return [{ ...said("m1", chatId, 1), channel: "discord" }];
      },
    };
    const talker = {
      send: async () => ({ chatId: "chat-1" }),
      ...(reads ? { history } : {}),
    };
    const registry = fakeRegistry([
      { id: "conn-1", connectionKind: "discord", client: talker, works: () => live.talker },
    ]);
    const deps = portsOver(registry, () => "discord_2");
    return { messages: connectionPorts(deps, "discord", "discord_2")!.messages, asked, live };
  }

  const chatId = "chat-1" as ChatId;

  it("is present only where the Talk reads history", () => {
    expect(portsFor(false).messages).toBeNull();
    expect(portsFor(true).messages).toMatchObject({ live: true, byAccount: null });
  });

  it("reads one chat live, naming the channel it backs", async () => {
    const { messages, asked } = portsFor(true);

    const page = await messages!.query({ chatId, newerThan: "5", limit: 5000 });

    expect(page.map((message) => message.channel)).toEqual(["discord_2"]);
    expect(asked).toEqual([{ chatId, newerThan: "5", limit: 1000 }]);
    await expect(messages!.query({})).rejects.toThrow("reads one chat at a time");
  });

  it("reads after a cursor as older than its message, and unbounded back to the limit", async () => {
    const { messages, asked } = portsFor(true);

    await messages!.query({
      chatId,
      after: {
        source: "discord_2",
        timestamp: 1,
        direction: "inbound",
        ref: "chat-1:42",
        body: null,
      },
    });
    await messages!.query({ chatId, limit: 20 });

    expect(asked).toEqual([
      { chatId, olderThan: "42", limit: 100 },
      { chatId, limit: 20 },
    ]);
  });

  it("says so while talk is locked", async () => {
    const { messages, live } = portsFor(true);
    live.talker = false;
    await expect(messages!.query({ chatId })).rejects.toThrow("while its connection is locked");
  });
});

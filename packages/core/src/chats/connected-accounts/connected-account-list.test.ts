import type { Service } from "../../connections/service-adapter.js";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import type { ChannelMessage, ChatId, InboundEvent } from "@rome-os/app-runtime";
import type * as connections from "../../connections/messaging/message.js";
import {
  cannotSignIn,
  fakeService,
  legacyMessage,
  makeFakeActorFactory,
  uncheckedAdapter,
} from "../../connections/test-fixtures.js";
import { ConnectionRegistry } from "../../connections/registry.js";
import { DrizzleConnectionsRepository } from "../../connections/repository-db.js";
import type { Connection } from "../../connections/types.js";
import { channels as channelRecords } from "../../db/schema.js";
import { LinkedInStoreRepository } from "../../db/repositories/linkedin-store.js";
import { WhatsAppStoreRepository } from "../../db/repositories/whatsapp-store.js";
import { createTestDb, kindChannelOf, type TestDb } from "../../test/db.js";
import type { Accounts } from "../accounts/accounts.js";
import { channelMessageOrder } from "../history/messages.js";
import { channelList, joinLaterChannel } from "./connected-account-list.js";
import type { ConnectionPortsDeps } from "./connection-ports.js";
import {
  type AnyMessagingClient,
  type MessagingAdapter,
  type MessagingFeatures,
} from "../../connections/messaging/adapter.js";
import { portsOver } from "../../test/fake-connections.js";
import { AccountNotConnected } from "../../connections/index.js";

const noAccounts: Accounts = {
  listAccounts: async () => ({ accounts: [] }),
  resolve: async () => null,
};

function message(
  overrides: Partial<Omit<ChannelMessage, "channel" | "direction">> = {},
): connections.Message {
  return legacyMessage({
    messageId: "m-1",
    chatId: "c-1" as ChatId,
    senderId: "guardian",
    text: "hello",
    attachments: [],
    timestamp: new Date(0),
    ...overrides,
  });
}

/** A pasted-token service whose every talker epoch is recorded. */
function talkKind(
  service: string,
  ports: { receives?: false } = {},
  direct: MessagingFeatures["directChats"] | null = null,
  activity: MessagingFeatures["working"] | null = null,
  directory: MessagingFeatures["chats"] | null = null,
): {
  descriptor: Service;
  messaging: MessagingAdapter;
  epochs: Array<{ deliver?: (m: connections.Message) => void }>;
} {
  const epochs: Array<{ deliver?: (m: connections.Message) => void }> = [];
  return {
    epochs,
    messaging: uncheckedAdapter({
      features: [
        ...(direct ? (["directChats"] as const) : []),
        ...(activity ? (["working"] as const) : []),
        ...(directory ? (["chats"] as const) : []),
      ],
      ...ports,
      createClient(): AnyMessagingClient {
        const epoch: (typeof epochs)[number] = {};
        epochs.push(epoch);
        return {
          receive: (deliver) =>
            Effect.suspend(() => {
              epoch.deliver = deliver;
              return Effect.never;
            }),
          send: (chatId) => Effect.succeed({ chatId, messageId: `sent-${epochs.length}` }),
          ...(direct && { directChats: direct }),
          ...(activity && { working: activity }),
          ...(directory && { chats: directory }),
        };
      },
    }),
    descriptor: {
      id: service,
      name: service,
      agentSummary: "A service for tests.",
      needsRomeCloud: false,
      ...cannotSignIn,
    },
  };
}

describe("channelList", () => {
  let testDb: TestDb | undefined;
  afterEach(() => testDb?.close());

  function setup(
    kinds: Array<{ descriptor: Service; messaging?: MessagingAdapter }>,
    admit = async (_id: string, _service: string, inbound: ChannelMessage) =>
      inbound.senderId === "guardian",
    admission?: { admissionTimeoutMs?: number },
    connectionAccounts?: Record<string, Accounts>,
  ) {
    testDb = createTestDb();
    const registry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(testDb.db),
    });
    for (const kind of kinds) registry.register(kind.descriptor, kind);
    const channels = channelList({
      db: testDb.db,
      whatsAppAccounts: noAccounts,
      linkedInAccounts: noAccounts,
      connections: {
        ...portsOver(registry),
        admit,
        ...(admission ? { admission } : {}),
      },
      ...(connectionAccounts ? { connectionAccounts } : {}),
    });
    return { registry, channels };
  }

  it("gives every service with a Talk a channel, beside the read-backed ones", () => {
    const actOnly: Service = {
      id: "github",
      name: "github",
      agentSummary: "A service for tests.",
      needsRomeCloud: false,
      ...fakeService(makeFakeActorFactory(), cannotSignIn),
    };
    const { channels } = setup([
      talkKind("whatsapp"),
      talkKind("linkedin", { receives: false }),
      talkKind("telegram"),
      { descriptor: actOnly },
    ]);

    expect(channels.map((channel) => channel.name)).toEqual(["whatsapp", "linkedin", "telegram"]);
    const [whatsapp, linkedin, telegram] = channels;
    expect(whatsapp).toMatchObject({ accounts: noAccounts });
    expect(whatsapp?.send).not.toBeNull();
    expect(whatsapp?.inbound).not.toBeNull();
    expect(linkedin?.send).not.toBeNull();
    expect(linkedin?.inbound).toBeNull();
    expect(telegram).toMatchObject({ accounts: null, messages: null });
  });

  it("gives a Connection-backed channel the address book named for its service", () => {
    const book: Accounts = { ...noAccounts };
    const { channels } = setup([talkKind("agents"), talkKind("telegram")], undefined, undefined, {
      agents: book,
    });
    const named = (name: string) => channels.find((channel) => channel.name === name);
    expect(named("agents")?.accounts).toBe(book);
    expect(named("telegram")?.accounts).toBeNull();
  });

  it("rejects a send nothing backs, and sends through the Connection once one does", async () => {
    const { registry, channels } = setup([talkKind("telegram")]);
    const telegram = channels.find((channel) => channel.name === "telegram")!;

    await expect(telegram.send!.send("c-1" as ChatId, { text: "hi" })).rejects.toThrow(
      'No connection backs channel "telegram"',
    );

    const connection = await registry.connect("telegram");
    await registry.giveGrant(connection.connectionKind, connection.id, {
      credential: {
        material: { token: "t" },
        expiresAt: "never",
      },
    });
    await expect(telegram.send!.send("c-1" as ChatId, { text: "hi" })).resolves.toMatchObject({
      messageId: "sent-1",
    });
  });

  it("reaches an account directly only through a Connection that offers it", async () => {
    const find = rs.fn((id: string) => Effect.succeed(id as ChatId));
    const { registry, channels } = setup([talkKind("telegram", {}, { find }), talkKind("discord")]);
    const telegram = channels.find((channel) => channel.name === "telegram")!;
    const discord = channels.find((channel) => channel.name === "discord")!;

    // Nothing backs either channel yet: the lookup says so, as a send would.
    await expect(telegram.send!.direct!.chatFor("u-1")).rejects.toBeInstanceOf(AccountNotConnected);

    for (const service of ["telegram", "discord"]) {
      const connection = await registry.connect(service);
      await registry.giveGrant(connection.connectionKind, connection.id, {
        credential: {
          material: { token: "t" },
          expiresAt: "never",
        },
      });
    }
    await expect(telegram.send!.direct!.chatFor("u-1")).resolves.toBe("u-1");
    // A Connection whose talker offers no direct messaging.
    expect(discord.send!.direct).toBeNull();
  });

  it("lists the conversations its Connections see, leaving out one whose read fails", async () => {
    const listConversations = rs.fn((_input: { limit: number }) =>
      Effect.succeed({
        conversations: [
          {
            ref: { connectionId: "unused", chatId: "general" as ChatId },
            connectionKind: "discord",
            service: "discord",
            kind: "channel" as const,
            displayName: "general",
          },
        ],
      }),
    );
    const { registry, channels } = setup([
      talkKind("discord", {}, null, null, { list: listConversations }),
      talkKind("feishu", {}, null, null, {
        list: () => Effect.fail(new Error("provider down")),
      }),
    ]);
    const discord = channels.find((channel) => channel.name === "discord")!;
    const feishu = channels.find((channel) => channel.name === "feishu")!;

    // Nothing backs the channel yet, so it sees no conversations.
    await expect(discord.directory!.listConversations({ limit: 10 })).resolves.toEqual([]);

    const ids: Record<string, string> = {};
    for (const service of ["discord", "feishu"]) {
      const connection = await registry.connect(service);
      await registry.giveGrant(connection.connectionKind, connection.id, {
        credential: {
          material: { token: "t" },
          expiresAt: "never",
        },
      });
      ids[service] = connection.id;
    }
    const listed = await discord.directory!.listConversations({ limit: 10 });
    expect(listed.map((conversation) => conversation.displayName)).toEqual(["general"]);
    // The Connection reads the page it was asked for, without the narrowing.
    expect(listConversations).toHaveBeenLastCalledWith({ limit: 10 });

    // Narrowed to a Connection that does not back the channel, it reads nothing.
    listConversations.mockClear();
    await expect(
      discord.directory!.listConversations({ limit: 10, connectionId: ids.feishu }),
    ).resolves.toEqual([]);
    expect(listConversations).not.toHaveBeenCalled();
    await expect(
      discord.directory!.listConversations({ limit: 10, connectionId: ids.discord }),
    ).resolves.toHaveLength(1);

    await expect(feishu.directory!.listConversations({ limit: 10 })).resolves.toEqual([]);
  });

  it("shows typing through the send port once a Connection offers it", async () => {
    const show = rs.fn(() => Effect.succeed(Effect.void));
    const { registry, channels } = setup([talkKind("telegram", {}, null, { show })]);
    const send = channels.find((channel) => channel.name === "telegram")!.send!;

    expect(send.activity).toBeNull();
    const connection = await registry.connect("telegram");
    await registry.giveGrant(connection.connectionKind, connection.id, {
      credential: {
        material: { token: "t" },
        expiresAt: "never",
      },
    });
    await send.activity!.begin({ chatId: "c-1" as ChatId, messageId: "m-1" });
    expect(show).toHaveBeenCalledWith("c-1", "m-1");
    // The sign stands on a message, so work that names none shows nothing.
    await expect(send.activity!.begin({ chatId: "c-1" as ChatId })).resolves.toBeNull();
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("delivers admitted, answerable messages to a subscription that outlives reconnects", async () => {
    const service = talkKind("telegram");
    const { registry, channels } = setup([service]);
    const telegram = channels.find((channel) => channel.name === "telegram")!;

    // Subscribed before any Connection exists.
    const heard: InboundEvent[] = [];
    const failing = rs.fn(async () => {
      throw new Error("boom");
    });
    telegram.inbound!.subscribe(failing);
    telegram.inbound!.subscribe(async (event) => {
      heard.push(event);
    });

    const connection = await registry.connect("telegram");
    const grant = { material: { token: "first" }, expiresAt: "never" as const };
    await registry.giveGrant(connection.connectionKind, connection.id, { credential: grant });
    service.epochs[0]!.deliver?.(message({ messageId: "stranger", senderId: "unknown" }));
    service.epochs[0]!.deliver?.(message({ messageId: "empty", text: "  " }));
    service.epochs[0]!.deliver?.(message({ messageId: "first" }));
    await rs.waitFor(() => expect(heard.map((e) => e.message.messageId)).toEqual(["first"]));
    expect(heard[0]?.kind).toBe("message");
    expect(heard[0]?.ref).toEqual({ connectionId: connection.id, chatId: "c-1" });
    expect(failing).toHaveBeenCalledTimes(1);

    await registry.giveGrant(connection.connectionKind, connection.id, {
      credential: {
        ...grant,
        material: { token: "2" },
      },
    });
    service.epochs[1]!.deliver?.(message({ messageId: "second" }));
    await rs.waitFor(() =>
      expect(heard.map((e) => e.message.messageId)).toEqual(["first", "second"]),
    );
  });

  it("keeps two subscriptions of one handler independent", async () => {
    const service = talkKind("telegram");
    const { registry, channels } = setup([service]);
    const inbound = channels.find((channel) => channel.name === "telegram")!.inbound!;
    const heard: string[] = [];
    const handler = async (event: InboundEvent) => {
      heard.push(event.message.messageId);
    };
    const first = inbound.subscribe(handler);
    inbound.subscribe(handler);

    const connection = await registry.connect("telegram");
    await registry.giveGrant(connection.connectionKind, connection.id, {
      credential: {
        material: { token: "t" },
        expiresAt: "never",
      },
    });
    service.epochs[0]!.deliver?.(message({ messageId: "both" }));
    await rs.waitFor(() => expect(heard).toEqual(["both", "both"]));

    first();
    service.epochs[0]!.deliver?.(message({ messageId: "second only" }));
    await rs.waitFor(() => expect(heard).toEqual(["both", "both", "second only"]));
  });

  it("follows a Connection removed and connected again", async () => {
    const service = talkKind("telegram");
    const { registry, channels } = setup([service]);
    const inbound = channels.find((channel) => channel.name === "telegram")!.inbound!;
    const heard: string[] = [];
    inbound.subscribe(async (event) => {
      heard.push(event.message.messageId);
    });
    const grant = { material: { token: "t" }, expiresAt: "never" as const };

    const first = await registry.connect("telegram");
    await registry.giveGrant(first.connectionKind, first.id, { credential: grant });
    await registry.remove(first.id);
    const second = await registry.connect("telegram");
    await registry.giveGrant(second.connectionKind, second.id, { credential: grant });
    service.epochs[1]!.deliver?.(message({ messageId: "after reconnect" }));

    await rs.waitFor(() => expect(heard).toEqual(["after reconnect"]));
  });

  it("hears one conversation's events in order, without waiting on another conversation", async () => {
    const service = talkKind("telegram");
    const { registry, channels } = setup([service]);
    const inbound = channels.find((channel) => channel.name === "telegram")!.inbound!;
    const started: string[] = [];
    let releaseFirst!: () => void;
    inbound.subscribe(async (event) => {
      const id = event.message.messageId;
      started.push(id);
      if (id === "c1-first") {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        throw new Error("first fails after it is released");
      }
    });

    const connection = await registry.connect("telegram");
    await registry.giveGrant(connection.connectionKind, connection.id, {
      credential: {
        material: { token: "t" },
        expiresAt: "never",
      },
    });
    const deliver = service.epochs[0]!.deliver!;
    deliver(message({ messageId: "c1-first", chatId: "c-1" as ChatId }));
    deliver(message({ messageId: "c1-second", chatId: "c-1" as ChatId }));
    deliver(message({ messageId: "c2-first", chatId: "c-2" as ChatId }));

    // c-2 is heard while c-1's first event is still in its handler.
    await rs.waitFor(() => expect(started).toEqual(["c1-first", "c2-first"]));
    releaseFirst();
    // c-1's second event starts only once its first has settled, even though
    // that one failed.
    await rs.waitFor(() => expect(started).toEqual(["c1-first", "c2-first", "c1-second"]));
  });

  it("keeps a conversation's order when admission finishes out of order", async () => {
    const service = talkKind("telegram");
    // Admission for the first message finishes after admission for the second,
    // as two pooled database queries can.
    const { registry, channels } = setup([service], async (_id, _service, inbound) => {
      if (inbound.messageId === "one") await new Promise((resolve) => setTimeout(resolve, 30));
      return true;
    });
    const heard: string[] = [];
    channels
      .find((channel) => channel.name === "telegram")!
      .inbound!.subscribe(async (event) => {
        heard.push(event.message.messageId);
      });

    const connection = await registry.connect("telegram");
    await registry.giveGrant(connection.connectionKind, connection.id, {
      credential: {
        material: { token: "t" },
        expiresAt: "never",
      },
    });
    service.epochs[0]!.deliver?.(message({ messageId: "one" }));
    service.epochs[0]!.deliver?.(message({ messageId: "two" }));
    await rs.waitFor(() => expect(heard).toEqual(["one", "two"]));
  });

  it("fails a stuck admission closed and admits the conversation's next message", async () => {
    const service = talkKind("telegram");
    const { registry, channels } = setup(
      [service],
      (_id, _service, inbound) =>
        inbound.messageId === "stuck" ? new Promise<boolean>(() => {}) : Promise.resolve(true),
      { admissionTimeoutMs: 30 },
    );
    const heard: string[] = [];
    channels
      .find((channel) => channel.name === "telegram")!
      .inbound!.subscribe(async (event) => {
        heard.push(event.message.messageId);
      });

    const connection = await registry.connect("telegram");
    await registry.giveGrant(connection.connectionKind, connection.id, {
      credential: {
        material: { token: "t" },
        expiresAt: "never",
      },
    });
    service.epochs[0]!.deliver?.(message({ messageId: "stuck" }));
    service.epochs[0]!.deliver?.(message({ messageId: "next" }));
    await rs.waitFor(() => expect(heard).toEqual(["next"]));
  });

  it("drops events still queued for a handler once it unsubscribes", async () => {
    const service = talkKind("telegram");
    const { registry, channels } = setup([service]);
    const inbound = channels.find((channel) => channel.name === "telegram")!.inbound!;
    const started: string[] = [];
    let releaseFirst!: () => void;
    const unsubscribe = inbound.subscribe(async (event) => {
      started.push(event.message.messageId);
      if (event.message.messageId === "held") {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
    });

    const connection = await registry.connect("telegram");
    await registry.giveGrant(connection.connectionKind, connection.id, {
      credential: {
        material: { token: "t" },
        expiresAt: "never",
      },
    });
    service.epochs[0]!.deliver?.(message({ messageId: "held" }));
    service.epochs[0]!.deliver?.(message({ messageId: "queued" }));
    await rs.waitFor(() => expect(started).toEqual(["held"]));

    unsubscribe();
    releaseFirst();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(started).toEqual(["held"]);
  });

  it("lets no slow or synchronously throwing handler hold up another subscriber", async () => {
    const service = talkKind("telegram");
    const { registry, channels } = setup([service]);
    const inbound = channels.find((channel) => channel.name === "telegram")!.inbound!;

    // Never settles: a subscriber stuck on the first event.
    inbound.subscribe(() => new Promise<void>(() => {}));
    // Throws before it returns a promise.
    inbound.subscribe((() => {
      throw new Error("sync boom");
    }) as unknown as (event: InboundEvent) => Promise<void>);
    const heard: string[] = [];
    inbound.subscribe(async (event) => {
      heard.push(event.message.messageId);
    });

    const connection = await registry.connect("telegram");
    await registry.giveGrant(connection.connectionKind, connection.id, {
      credential: {
        material: { token: "t" },
        expiresAt: "never",
      },
    });
    service.epochs[0]!.deliver?.(message({ messageId: "first" }));
    service.epochs[0]!.deliver?.(message({ messageId: "second" }));
    await rs.waitFor(() => expect(heard).toEqual(["first", "second"]));
  });
});

describe("joinLaterChannel", () => {
  let testDb: TestDb | undefined;
  afterEach(() => testDb?.close());

  it("joins a second Connection's channel once, and its first message reaches a subscriber once", async () => {
    testDb = createTestDb();
    const service = talkKind("telegram");
    const registry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(testDb.db),
    });
    registry.register(service.descriptor, service);
    const first = await registry.connect("telegram");
    const channelOf = (connection: Pick<Connection, "id" | "connectionKind">) =>
      connection.id === first.id ? "telegram" : `later-${connection.id}`;
    const ports = { ...portsOver(registry, channelOf), admit: async () => true };
    const channels = channelList({
      db: testDb.db,
      whatsAppAccounts: noAccounts,
      linkedInAccounts: noAccounts,
      connections: ports,
    });
    // What index.ts does: every channel a chat unlock adds, the hook hears.
    const joined: string[] = [];
    const heard: InboundEvent[] = [];
    registry.onUnlocked("chat", (connection) => {
      const channel = joinLaterChannel({ ...ports, db: testDb!.db, channels }, connection);
      if (!channel) return;
      joined.push(channel.name);
      channel.inbound!.subscribe(async (event) => {
        heard.push(event);
      });
    });
    const grant = { material: { token: "t" }, expiresAt: "never" as const };

    await registry.giveGrant(first.connectionKind, first.id, { credential: grant });
    expect(joined).toEqual([]);

    const second = await registry.connectAnother("telegram");
    await registry.giveGrant(second.connectionKind, second.id, { credential: grant });
    expect(joined).toEqual([`later-${second.id}`]);
    service.epochs[1]!.deliver?.(message({ messageId: "to the second bot" }));

    await rs.waitFor(() => expect(heard).toHaveLength(1));
    expect(heard[0]?.message.channel).toBe(`later-${second.id}`);
    expect(heard[0]?.ref.connectionId).toBe(second.id);
    // A second attachment would deliver each message twice.
    service.epochs[1]!.deliver?.(message({ messageId: "next" }));
    await rs.waitFor(() =>
      expect(heard.map((event) => event.message.messageId)).toEqual(["to the second bot", "next"]),
    );
    expect(channels.filter((channel) => channel.name === `later-${second.id}`)).toHaveLength(1);
  });
});

describe.each(["whatsapp", "linkedin"])("the stored history of %s", (kind) => {
  const said = ["one", "two", "three"];
  let testDb: TestDb;
  let registry: ConnectionRegistry;

  beforeEach(async () => {
    testDb = createTestDb();
    const { db } = testDb;
    registry = new ConnectionRegistry({ repository: new DrizzleConnectionsRepository(db) });
    const talked = talkKind(kind, { receives: false });
    registry.register(talked.descriptor, talked);
    for (const account of ["first", "second"]) {
      // All in one second and one chat, so only the message ids tell them apart.
      const at = new Date(1_000_000);
      const ids = said.map((word) => `${word} to ${account}`);
      await new WhatsAppStoreRepository(db).mirrorOf(account).upsertMessages(
        ids.map((id) => ({
          id,
          chatJid: "1555@s.whatsapp.net",
          fromMe: false,
          timestamp: at,
          type: "text",
          text: id,
          hasMedia: false,
        })),
      );
      await new LinkedInStoreRepository(db).mirrorOf(account).upsertMessages(
        ids.map((id) => ({
          messageId: id,
          threadId: "1555@s.whatsapp.net",
          senderIsSelf: false,
          sentAt: at,
          text: id,
        })),
      );
      db.insert(channelRecords)
        .values({
          id: account === "first" ? kind : "later",
          connectionKind: kind,
          platform: kind,
          platformAccountId: account,
          createdAt: new Date(0),
        })
        .run();
    }
  });

  afterEach(() => {
    testDb.close();
  });

  const listed = (later: boolean) =>
    channelList({
      db: testDb.db,
      whatsAppAccounts: noAccounts,
      linkedInAccounts: noAccounts,
      connections: portsOver(registry),
      laterChannels: later ? [{ name: "later", connectionKind: kind }] : [],
    });
  const history = (channels: ReturnType<typeof listed>, name: string) =>
    channels.find((channel) => channel.name === name)!.messages!;
  const all = { since: new Date(0) };

  it("is each channel's own account's", async () => {
    const channels = listed(true);

    for (const [name, account] of [
      [kind, "first"],
      ["later", "second"],
    ] as const) {
      const messages = await history(channels, name).query(all);
      expect(messages.map((message) => message.text)).toEqual([
        `three to ${account}`,
        `two to ${account}`,
        `one to ${account}`,
      ]);
      expect(new Set(messages.map((message) => message.channel))).toEqual(new Set([name]));
    }
    // The first channel's timeline covers every account, so a second one would tell each twice.
    expect(history(channels, "later").byAccount).toBeNull();
  });

  it("pages a later channel past messages of one second", async () => {
    const later = history(listed(true), "later");
    const chat = { ...all, chatId: "1555@s.whatsapp.net" as ChatId };
    const [newest] = await later.query({ ...chat, limit: 1 });
    const rest = await later.query({ ...chat, after: channelMessageOrder(newest!) });

    expect([newest!, ...rest].map((message) => message.text)).toEqual([
      "three to second",
      "two to second",
      "one to second",
    ]);
  });

  it("comes with a channel that joins while Rome runs", async () => {
    const channels = listed(false);
    const connection = await registry.connect(kind);
    joinLaterChannel(
      { ...portsOver(registry, () => "later"), db: testDb.db, channels },
      connection,
    );

    expect(await history(channels, "later").query(all)).toHaveLength(3);
  });
});

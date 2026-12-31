// Two personal accounts of the guardian, both connected, on one platform: a message
// one of them sends the other arrives as a person's. Telegram is played by a network
// that delivers what an account sends. From the transport up, all but the model runs as
// index.ts wires it. Built in test/ because it crosses Connections, Chats and Participation.

import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import type { Channel, ChatId, ChatRef } from "@rome-os/app-runtime";
import { Effect } from "effect";
import { memberContext, guardianSeatCreated } from "../access/application/members.js";
import { ownAccountConnected } from "../access/application/own-account-connect.js";
import { ChatSettingsRepository } from "../chat-settings/repository.js";
import { ChatSettingsService } from "../chat-settings/service.js";
import { chatsWiring } from "../chats-wiring.js";
import type { AnswerRequest } from "../chats/answering/answer.js";
import { ConnectionMessages } from "../chats/answering/listener.js";
import { accountLinkOf } from "../chats/connected-accounts/account-links.js";
import {
  connectionPorts,
  recordedChannelOf,
} from "../chats/connected-accounts/connection-ports.js";
import { saidByOwnOtherAccount } from "../chats/connected-accounts/own-accounts-talking.js";
import { ChatEvents } from "../chats/storage/events.js";
import type * as telegramUserModule from "../connections/kinds/telegram-user/telegram-user.js";
import type { Message } from "../connections/messaging/message.js";
import { type InboundRecording, inboundRecording } from "../connections/inbound-recording.js";
import { ConnectionRegistry } from "../connections/registry.js";
import { DrizzleConnectionsRepository } from "../connections/repository-db.js";
import { ChannelRecordsRepository } from "../db/repositories/channel-records.js";
import { chatMessages, guardianAuth } from "../db/schema.js";
import { entrance } from "../participation/entrance.js";
import { wakeGateLoader } from "../participation/wake-gate/index.js";
import { messagesSaid } from "../sessions/messages-said.js";
import { ChatsWebChatRepository } from "../webchat/chats-webchat-repository.js";
import { accountEntryPort } from "../wiring/entry.js";
import { createTestDb, type TestDb } from "./db.js";
import { portsOver } from "./fake-connections.js";

/** Every account's receiver, by its Telegram id. */
const network = new Map<string, (message: Message) => void>();
let lastId = 0;

/** `from` writes `to` a direct message, which arrives as Telegram delivers it. */
function say(from: string, to: string, text: string): string {
  const id = String(++lastId);
  network.get(to)?.({
    id,
    where: { chatId: from as ChatId, kind: "direct" },
    sender: { accountId: from },
    content: { text, attachments: [] },
    receivedBy: to,
    saidAt: new Date(),
    raw: {},
  });
  return id;
}

rs.mock("../connections/kinds/telegram-user/telegram-user.js", () => ({
  isTelegramUserSessionRejected: () => false,
  TelegramUserAdapter: class {
    connection = Effect.void;
    probe = Effect.void;
    constructor(private readonly settings: telegramUserModule.TelegramUserSettings) {}
    listen(deliver: (message: Message) => void) {
      network.set(this.settings.userId, deliver);
    }
    send(chatId: ChatId, { text }: { text?: string }) {
      return Effect.sync(() => ({
        chatId,
        messageId: say(this.settings.userId, chatId, text ?? ""),
      }));
    }
  },
}));

const { makeTelegramUserDescriptor, telegramUserMessaging, telegramUserMaterialFromSettings } =
  await import("../connections/kinds/telegram-user/descriptor.js");

const KIND = "telegram_user";
const PERSONAL = "1001";
const WORK = "1002";
/** An account of the guardian's that Rome does not hold. */
const UNCONNECTED = "1003";

let testDb: TestDb;
let registry: ConnectionRegistry;
let answered: AnswerRequest[];
let listener: ConnectionMessages;
let recording: InboundRecording;

beforeEach(async () => {
  network.clear();
  answered = [];
  testDb = createTestDb();
  const { db } = testDb;
  db.insert(guardianAuth)
    .values({ id: "seat", userId: "owner", passwordHash: "", createdAt: new Date() })
    .run();
  await guardianSeatCreated(memberContext(db), { accounts: [] });

  const records = new ChannelRecordsRepository(db, (kind) => accountLinkOf(registry)(kind));
  registry = new ConnectionRegistry({
    repository: new DrizzleConnectionsRepository(db),
    onEvent: (tx, event) => {
      if (event.kind === "connected") {
        records.claim(tx, { ...event.connection, account: event.reaches }, new Date());
      }
    },
  });
  registry.register(makeTelegramUserDescriptor(), { messaging: telegramUserMessaging() });
  await registry.load();
  for (const accountId of [PERSONAL, WORK, UNCONNECTED]) {
    db.transaction(await ownAccountConnected().prepare({ platform: "telegram", accountId }));
  }
  for (const userId of [PERSONAL, WORK]) {
    const settings = {
      apiId: 1,
      apiHash: "hash",
      sessionString: userId,
      phoneNumber: "+10000000000",
      userId,
      username: null,
      displayName: userId,
      connectedAt: "2026-01-01T00:00:00.000Z",
    };
    await registry.giveGrant(
      KIND,
      undefined,
      {
        credential: { material: telegramUserMaterialFromSettings(settings), expiresAt: "never" },
        account: { id: userId, name: userId },
      },
      { newConnection: true },
    );
  }

  const accountOf = (connectionId: string) => {
    const channel = records.idOf(connectionId);
    return channel === null ? null : records.accountOf(channel);
  };
  const channelOf = recordedChannelOf(records, () => true);
  const door = entrance(accountEntryPort({ db }));
  const ports = {
    ...portsOver(registry, channelOf, accountOf),
    entry: (connectionId: string, message: { senderId: string }) =>
      door.message({
        platform: accountOf(connectionId)?.platform ?? "telegram",
        id: message.senderId,
      }),
  };
  const channels = registry.find(KIND).map((connection): Channel => {
    const name = channelOf(connection) ?? "";
    const built = connectionPorts(ports, KIND, name);
    if (!built) throw new Error("the account has no channel");
    return { name, send: built.send, inbound: built.inbound };
  });
  const wired = chatsWiring(db, {
    accountOf: (channel) => records.accountOf(channel),
    platformOfChannel: (channel) => records.platformOfChannel(channel),
    channelsOn: (platform) => records.sendersOn(platform) ?? [],
  });
  const events = new ChatEvents();
  recording = inboundRecording(
    {
      chats: wired.chats,
      messages: wired.messages,
      events,
      adapters: wired.adapters,
      hold: (id) => {
        wired.links.wakeUndecided(id);
        return () => wired.links.wakeDecided(id);
      },
    },
    channels,
  );
  const settings = new ChatSettingsService({
    repository: new ChatSettingsRepository(db, wired),
    connections: registry,
    channelOf,
    channels: () => undefined,
    listAgents: () => [],
    onChanged: async () => {},
  });
  const chatSettings = { get: (ref: ChatRef) => settings.get(ref) };
  listener = new ConnectionMessages({
    // An agent that always answers.
    answer: async (request) => {
      answered.push(request);
      // Enough to tell that they never stop.
      if (answered.length >= 20) return;
      const channel = channels.find(({ name }) => name === request.channel);
      await channel?.send?.send(request.threadId as ChatId, { text: "Sure." });
    },
    chatSettings: chatSettings as never,
    chatStop: async () => ({ status: "no_active_turn" }) as never,
    channels,
    messagesSaid: messagesSaid({
      chats: wired.chats,
      sessions: new ChatsWebChatRepository(db),
      recording,
      events,
      wakes: wired.links,
      ownAccount: () => false,
    }),
    wakeGateFor: wakeGateLoader({
      chatSettings: chatSettings.get,
      policies: async () => [],
      connectionKindOf: () => KIND,
    }),
    fromOwnOtherAccount: (message) => saidByOwnOtherAccount(records, () => false, message),
  });
  await listener.register();
  await rs.waitFor(() => expect([...network.keys()].sort()).toEqual([PERSONAL, WORK]));
});

afterEach(async () => {
  listener.unregister();
  await registry.stopAll();
  testDb.close();
});

it("records what one says to the other, and wakes nobody", async () => {
  say(PERSONAL, WORK, "Note to self");
  say(WORK, PERSONAL, "Read it");
  say(UNCONNECTED, WORK, "What is on today?");
  await rs.waitFor(() => expect(testDb.db.select().from(chatMessages).all()).toHaveLength(3));
  await recording.settled();

  expect(answered.map(({ text }) => text)).toEqual(["What is on today?"]);
  const said = testDb.db.select().from(chatMessages).all();
  expect(said.map(({ text }) => text)).toEqual(["Note to self", "Read it", "What is on today?"]);
});

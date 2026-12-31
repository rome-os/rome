// The Discord descriptor. Two layers under test:
//   1. descriptor shape / token-validate wiring — pure.
//   2. fault mapping — a fake DiscordAdapter (rs.mock of ../../connections/kinds/discord/discord.js)
//      captures the descriptor's `onGatewayFault` wiring and lets us drive a
//      login rejection (DiscordjsError) and live gateway faults, asserting they
//      surface as CredentialRejected{ grant: "bot" } vs. Disconnected.
//
// The real DiscordAdapter constructs a live discord.js Client (gateway I/O), so
// unlike telegram's transformer seam we mock the adapter module wholesale — the
// descriptor's own mapping arithmetic is what this file pins, and the adapter's
// transport internals are covered by discord.test.ts.

import { beforeEach, describe, expect, it, rs } from "@rstest/core";
import { DiscordjsError, DiscordjsErrorCodes } from "discord.js";
import { fakeKit, driven, type DrivenTalker } from "../../test-fixtures.js";
import type { ChannelMessage, ChatId, MessageReceipt } from "@rome-os/app-runtime";
import type * as connections from "../../messaging/message.js";
import type {
  ConnectionApi,
  ConnectionApiRequest,
  ConnectionApiResult,
} from "../../../apps/platform-requests.js";
import { CredentialRejected, Disconnected } from "../../errors.js";
import { type ReceiveFault } from "../../messaging/adapter.js";
import { describeMessagingAdapter } from "../../../test/messaging-adapter-suite.js";

// ── Fake DiscordAdapter (module mock) ──────────────────────────────────────
// Captures the config the descriptor passes (so we can drive onGatewayFault)
// and lets a test make start() reject with a chosen error.
type FakeConfig = {
  botToken: string;
  commands?: unknown;
  onGatewayFault?: (f: { kind: "credential" | "transport"; cause: unknown }) => void;
};
type FakeChat = {
  id: string;
  name: string;
  guildId: string;
  guildName: string;
  type: "text" | "news" | "thread" | "forum";
  parentId?: string;
  archived?: boolean;
};
const fakeState: {
  lastConfig?: FakeConfig;
  startError: unknown;
  typedThread?: string;
  inbound?: (msg: connections.Message) => Promise<void>;
  sent: Array<{ chatId: ChatId; message: unknown }>;
  apiRequests: ConnectionApiRequest[];
  apiResult: ConnectionApiResult;
  stopCalls: number;
  channels: FakeChat[];
  archivedThreads: FakeChat[];
  archiveReads: number;
  ready: boolean;
  hidden: string[];
} = {
  startError: null,
  sent: [],
  apiRequests: [],
  apiResult: { response: { status: 200, headers: {}, body: { ok: true } } },
  stopCalls: 0,
  channels: [],
  archivedThreads: [],
  archiveReads: 0,
  ready: true,
  hidden: [],
};

rs.mock("./discord.js", () => ({
  DiscordAdapter: class {
    constructor(readonly config: FakeConfig) {
      fakeState.lastConfig = config;
    }
    onInbound(handler: (msg: connections.Message) => Promise<void>): void {
      fakeState.inbound = handler;
    }
    async directConversationFor(userId: string): Promise<string> {
      return `dm-${userId}`;
    }
    async start(): Promise<void> {
      if (fakeState.startError) throw fakeState.startError;
    }
    async stop(): Promise<void> {
      fakeState.stopCalls++;
    }
    async send(chatId: ChatId, message: unknown): Promise<MessageReceipt> {
      fakeState.sent.push({ chatId, message });
      return { chatId, messageId: "sent-1" };
    }
    async saveIncomingAttachments(msg: { attachments: unknown[] }): Promise<unknown[]> {
      return msg.attachments;
    }
    async notifyTyping(threadId: string): Promise<void> {
      fakeState.typedThread = threadId;
    }
    isReady() {
      return fakeState.ready;
    }
    sees(chat: { id: string }) {
      return !fakeState.hidden.includes(chat.id);
    }
    listGuildChannels() {
      return fakeState.channels;
    }
    async listArchivedThreads() {
      fakeState.archiveReads++;
      return fakeState.archivedThreads;
    }
    async executeApiRequest(request: ConnectionApiRequest) {
      fakeState.apiRequests.push(request);
      if (fakeState.apiResult.response?.status === 401)
        fakeState.lastConfig?.onGatewayFault?.({ kind: "credential", cause: new Error("401") });
      return fakeState.apiResult;
    }
  },
}));

// Import AFTER the mock is registered.
const { discordMessaging, makeDiscordDescriptor } = await import("./descriptor.js");

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

const deps = {
  botOf: () => undefined,
  chatSettings: {} as never,
};

const validCred = () => ({ material: { token: "bot-token" }, expiresAt: "never" as const });

// DiscordjsError's constructor is `private` in the typings (it's an internal
// factory type), so construct a genuine instance via Reflect.construct — real
// enough for `instanceof DiscordjsError` in isDiscordAuthError, without the
// TS2673 private-constructor error a `new DiscordjsError(...)` call raises.
function discordError(code: DiscordjsErrorCodes): DiscordjsError {
  return Reflect.construct(DiscordjsError, [code]) as DiscordjsError;
}

function buildTalker(startError: unknown = null): {
  talker: DrivenTalker;
  faults: ReceiveFault[];
  start: () => void;
} {
  fakeState.startError = startError;
  const messaging = discordMessaging(deps);
  const talker = driven(
    messaging.createClient(validCred(), fakeKit({ connectionId: "discord-test" }).kit),
  );
  const faults: ReceiveFault[] = [];
  return {
    talker,
    faults,
    start: () =>
      talker.start(
        () => {},
        (err) => faults.push(err),
      ),
  };
}

beforeEach(() => {
  fakeState.lastConfig = undefined;
  fakeState.startError = null;
  fakeState.typedThread = undefined;
  fakeState.inbound = undefined;
  fakeState.sent = [];
  fakeState.apiRequests = [];
  fakeState.apiResult = { response: { status: 200, headers: {}, body: { ok: true } } };
  fakeState.stopCalls = 0;
  fakeState.channels = [];
  fakeState.archivedThreads = [];
  fakeState.archiveReads = 0;
  fakeState.ready = true;
  fakeState.hidden = [];
});

describe("discord descriptor shape", () => {
  it("exposes inbound media and returns an awaitable stop()", async () => {
    const h = buildTalker();
    await expect(h.talker.directChats?.find("alice")).resolves.toBe("dm-alice");
    h.start();
    const attachments = h.talker.attachments;
    const message = {
      channel: "discord",
      direction: "inbound",
      messageId: "message-1",
      chatId: "chan-1" as ChatId,
      senderId: "user-1",
      text: "hi",
      attachments: [],
      timestamp: new Date(),
    } satisfies ChannelMessage;
    await expect(attachments?.save(message)).resolves.toEqual([]);
    const stopped = h.talker.stop();
    expect(stopped).toBeInstanceOf(Promise);
    await stopped;
  });

  it("hands each Connection's bot the commands made for that Connection", async () => {
    const commands = { list: [], ran: async () => "", suggest: async () => [] };
    const commandsOf = rs.fn(() => commands);
    const messaging = discordMessaging({ ...deps, commandsOf });
    messaging.createClient(validCred(), fakeKit({ connectionId: "discord-test" }).kit);

    expect(commandsOf).toHaveBeenCalledWith("discord-test");
    expect(fakeState.lastConfig?.commands).toBe(commands);
  });

  it("passes the opaque conversation id to the adapter and returns its receipt", async () => {
    const h = buildTalker();
    h.start();
    await expect(h.talker.send("chan-1" as ChatId, { text: "hi" })).resolves.toStrictEqual({
      chatId: "chan-1",
      messageId: "sent-1",
    });
    expect(fakeState.sent).toEqual([{ chatId: "chan-1", message: { text: "hi" } }]);
  });

  it("shows typing while Rome works on a message", async () => {
    const h = buildTalker();
    h.start();
    await h.talker.working?.show("chan-2" as ChatId, "msg-1");
    expect(fakeState.typedThread).toBe("chan-2");
  });

  it("exposes stable opaque directory ids with provider-local pagination", async () => {
    fakeState.channels = Array.from({ length: 3 }, (_, index) => ({
      id: `channel-${index}`,
      name: `channel-${index}`,
      guildId: "guild-1",
      guildName: "Rome",
      type: "text" as const,
    }));
    const chats = buildTalker().talker.chats;

    const first = await chats?.list({ limit: 2 });
    expect(first?.conversations.map((entry) => entry.ref)).toEqual([
      { connectionId: "discord-test", chatId: "channel-0" },
      { connectionId: "discord-test", chatId: "channel-1" },
    ]);
    expect(first?.nextCursor).toBeTruthy();

    const second = await chats?.list({
      limit: 2,
      cursor: first?.nextCursor,
    });
    expect(second?.conversations.map((entry) => entry.ref.chatId)).toEqual(["channel-2"]);
    expect(second?.nextCursor).toBeUndefined();
  });

  it("treats category members as settings owners and only threads as children", async () => {
    fakeState.channels = [
      {
        id: "text-1",
        name: "general",
        guildId: "guild-1",
        guildName: "Rome",
        type: "text",
        parentId: "category-1",
      },
      {
        id: "news-1",
        name: "announcements",
        guildId: "guild-1",
        guildName: "Rome",
        type: "news",
        parentId: "category-1",
      },
      {
        id: "forum-1",
        name: "support",
        guildId: "guild-1",
        guildName: "Rome",
        type: "forum",
        parentId: "category-1",
      },
      {
        id: "thread-1",
        name: "launch",
        guildId: "guild-1",
        guildName: "Rome",
        type: "thread",
        parentId: "text-1",
      },
    ];
    const chats = buildTalker().talker.chats;

    const settingsOwners = await chats?.list({ limit: 10 });
    expect(settingsOwners?.conversations).toEqual([
      expect.objectContaining({
        ref: { connectionId: "discord-test", chatId: "news-1" },
        kind: "channel",
      }),
      expect.objectContaining({
        ref: { connectionId: "discord-test", chatId: "text-1" },
        kind: "channel",
      }),
      expect.objectContaining({
        ref: { connectionId: "discord-test", chatId: "forum-1" },
        kind: "channel",
      }),
    ]);
    for (const conversation of settingsOwners?.conversations ?? []) {
      expect(conversation).not.toHaveProperty("parent");
    }

    const withThreads = await chats?.list({ limit: 10, includeTopics: true });
    expect(withThreads?.conversations.find(({ ref }) => ref.chatId === "thread-1")).toEqual(
      expect.objectContaining({
        kind: "topic",
        parent: { connectionId: "discord-test", chatId: "text-1" },
      }),
    );
  });

  it("lists archived threads once each, flagged archived, and refuses before the gateway is ready", async () => {
    const chat = { name: "general", guildId: "guild-1", guildName: "Rome" };
    fakeState.channels = [
      { ...chat, id: "text-1", type: "text" },
      { ...chat, id: "thread-1", name: "open", type: "thread", parentId: "text-1" },
      // Archived while the bot was online: the gateway still names it.
      { ...chat, id: "thread-2", name: "seen", type: "thread", parentId: "text-1", archived: true },
    ];
    fakeState.archivedThreads = [
      { ...chat, id: "thread-2", name: "seen", type: "thread", parentId: "text-1", archived: true },
      { ...chat, id: "thread-3", name: "old", type: "thread", parentId: "text-1", archived: true },
    ];
    const chats = buildTalker().talker.chats;

    const listed = await chats?.list({ limit: 10, includeArchived: true });

    expect(
      listed?.conversations.map(({ ref, archived }) => [ref.chatId, archived ?? false]),
    ).toEqual([
      ["text-1", false],
      ["thread-3", true],
      ["thread-1", false],
      ["thread-2", true],
    ]);

    const withoutArchived = await chats?.list({ limit: 10, includeTopics: true });
    expect(withoutArchived?.conversations.map(({ ref }) => ref.chatId)).toEqual([
      "text-1",
      "thread-1",
    ]);

    // A chat the bot may not see is not listed.
    fakeState.hidden = ["thread-1"];
    const seen = await chats?.list({ limit: 10, includeTopics: true });
    expect(seen?.conversations.map(({ ref }) => ref.chatId)).toEqual(["text-1"]);

    fakeState.ready = false;
    await expect(chats?.list({ limit: 10 })).rejects.toThrow("Discord is not connected yet");
  });

  it("pages a listing of archived threads from one read of the archives", async () => {
    const chat = { name: "general", guildId: "guild-1", guildName: "Rome" };
    fakeState.channels = [{ ...chat, id: "text-1", type: "text" }];
    const old = (id: string, name: string) => ({
      ...chat,
      id,
      name,
      type: "thread" as const,
      parentId: "text-1",
      archived: true,
    });
    fakeState.archivedThreads = [old("thread-1", "a"), old("thread-2", "b")];
    const chats = buildTalker().talker.chats;

    const first = await chats?.list({ limit: 2, includeArchived: true });
    // A rename between pages would shift a fresh read's offsets.
    fakeState.archivedThreads = [old("thread-1", "a"), old("thread-2", "z")];
    const second = await chats?.list({
      limit: 2,
      includeArchived: true,
      cursor: first?.nextCursor,
    });

    expect(
      [...(first?.conversations ?? []), ...(second?.conversations ?? [])].map(
        ({ ref }) => ref.chatId,
      ),
    ).toEqual(["thread-1", "thread-2", "text-1"]);
    expect(second?.nextCursor).toBeUndefined();
    expect(fakeState.archiveReads).toBe(1);
    // Another listing running alongside keeps its own snapshot.
    const other = await chats?.list({ limit: 2, includeArchived: true });
    const again = await chats?.list({ limit: 2, includeArchived: true });
    await expect(
      chats?.list({ limit: 2, includeArchived: true, cursor: other?.nextCursor }),
    ).resolves.toBeDefined();
    expect(again?.nextCursor).toBeDefined();
    // The snapshot ends with its last page.
    await expect(
      chats?.list({ limit: 2, includeArchived: true, cursor: first?.nextCursor }),
    ).rejects.toThrow("This Discord listing has expired");
  });

  describe("the bot's REST API, for the Discord CLI", () => {
    const request: ConnectionApiRequest = {
      method: "GET",
      path: "/users/@me",
      query: [],
      headers: {},
      body: null,
      timeoutMs: 30_000,
    };
    const running = () => {
      const apis = new Map<string, ConnectionApi>();
      const talker = driven(
        discordMessaging({ ...deps, apis }).createClient(
          validCred(),
          fakeKit({ connectionId: "discord-test" }).kit,
        ),
      );
      const faults: ReceiveFault[] = [];
      talker.start(
        () => {},
        (fault) => faults.push(fault),
      );
      return { ask: () => apis.get("discord-test")!(request), faults };
    };

    it("answers a request", async () => {
      await expect(running().ask()).resolves.toEqual({
        response: { status: 200, headers: {}, body: { ok: true } },
      });
      expect(fakeState.apiRequests).toEqual([request]);
    });

    it("reports a 401 as a refused credential, to the caller and the connection", async () => {
      fakeState.apiResult = {
        response: { status: 401, headers: {}, body: { message: "Unauthorized" } },
      };
      const { ask, faults } = running();
      await expect(ask()).rejects.toMatchObject({ name: "CredentialRejected", grant: "bot" });
      expect(faults).toEqual([expect.objectContaining({ name: "CredentialRejected" })]);
    });
  });
});

describe("discord inbound delivery", () => {
  it("delivers the transport's message as it is, field for field", async () => {
    const messaging = discordMessaging(deps);
    const talker = driven(
      messaging.createClient(validCred(), fakeKit({ connectionId: "discord-test" }).kit),
    );
    const delivered: connections.Message[] = [];
    talker.start(
      (msg) => void delivered.push(msg),
      () => {},
    );

    // A native-thread reply that mentions the bot and carries an image, so
    // every optional field Discord sets is present.
    const raw = { id: "msg-7", channelId: "thread-1" };
    const timestamp = new Date("2026-05-10T00:00:00Z");
    const emitted: connections.Message = {
      id: "msg-7",
      where: {
        chatId: "thread-1" as ChatId,
        kind: "group",
        name: "launch",
        thread: { parentChatId: "channel-1" as ChatId, startedBy: "bot-1" },
      },
      sender: { accountId: "user-1", name: "Alice Smith", handle: "alice" },
      content: {
        text: "see this",
        attachments: [
          {
            type: "image",
            url: "https://cdn.discordapp.com/attachments/1/2/photo.png",
            fileName: "photo.png",
          },
        ],
      },
      receivedBy: "bot-1",
      mentions: ["bot-1"],
      replyTo: { messageId: "msg-5" },
      saidAt: timestamp,
      raw,
    };
    await fakeState.inbound?.(emitted);

    expect(delivered).toStrictEqual([emitted]);
    expect(delivered[0].raw).toBe(raw);
    await talker.stop();
  });
});

describe("discord Talker fault mapping", () => {
  it("maps a login TokenInvalid to CredentialRejected{ grant: 'bot' }", async () => {
    const h = buildTalker(discordError(DiscordjsErrorCodes.TokenInvalid));
    h.start();
    await flush();
    expect(h.faults).toHaveLength(1);
    expect(h.faults[0]).toBeInstanceOf(CredentialRejected);
    expect((h.faults[0] as CredentialRejected).grant).toBe("bot");
  });

  it("maps a login DisallowedIntents to CredentialRejected{ grant: 'bot' }", async () => {
    const h = buildTalker(discordError(DiscordjsErrorCodes.DisallowedIntents));
    h.start();
    await flush();
    expect(h.faults[0]).toBeInstanceOf(CredentialRejected);
    expect((h.faults[0] as CredentialRejected).grant).toBe("bot");
  });

  it("maps a non-auth login failure to Disconnected", async () => {
    const h = buildTalker(new Error("ECONNRESET"));
    h.start();
    await flush();
    expect(h.faults[0]).toBeInstanceOf(Disconnected);
    expect(h.faults[0]).not.toBeInstanceOf(CredentialRejected);
  });

  it("maps a Discord error that refuses no credential to Disconnected", async () => {
    const h = buildTalker(discordError(DiscordjsErrorCodes.ClientNotReady));
    h.start();
    await flush();
    expect(h.faults[0]).toBeInstanceOf(Disconnected);
    expect(h.faults[0]).not.toBeInstanceOf(CredentialRejected);
  });

  it("routes a live 'credential' gateway fault to CredentialRejected{ grant: 'bot' }", async () => {
    const h = buildTalker();
    h.start();
    fakeState.lastConfig?.onGatewayFault?.({ kind: "credential", cause: new Error("invalidated") });
    await flush();
    expect(h.faults[0]).toBeInstanceOf(CredentialRejected);
    expect((h.faults[0] as CredentialRejected).grant).toBe("bot");
  });

  it("routes a live 'transport' gateway fault to Disconnected", async () => {
    const h = buildTalker();
    h.start();
    fakeState.lastConfig?.onGatewayFault?.({ kind: "transport", cause: new Error("shard died") });
    await flush();
    expect(h.faults[0]).toBeInstanceOf(Disconnected);
    expect(h.faults[0]).not.toBeInstanceOf(CredentialRejected);
  });
});

describeMessagingAdapter("discord", () => {
  let id = 0;
  return {
    descriptor: makeDiscordDescriptor(deps),
    messaging: discordMessaging(deps),
    credential: validCred(),
    profile: { botId: "bot-1", botUsername: "rome" },
    chatId: "channel-1" as ChatId,
    heardIn: { chatId: "channel-1", accountId: "user-1" },
    say: (text) =>
      fakeState.inbound?.({
        id: `said-${++id}`,
        where: { chatId: "channel-1" as ChatId, kind: "group" },
        sender: { accountId: "user-1", name: "Alice" },
        content: { text, attachments: [] },
        receivedBy: "bot-1",
        mentions: [],
        saidAt: new Date(),
        raw: {},
      }),
    sent: () =>
      fakeState.sent.map(({ chatId, message }) => ({
        to: chatId,
        text: (message as { text: string }).text,
      })),
    closed: () => fakeState.stopCalls > 0,
  };
});

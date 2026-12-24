import { settled } from "../../actor/messaging-client.js";
import { createHmac } from "node:crypto";
import { describe, expect, it, rs } from "@rstest/core";
import type { ChatId } from "@rome-os/app-runtime";
import { Effect } from "effect";
import type { Message } from "../../messaging/message.js";
import type { MailboxRead } from "../../types.js";
import { DiscordAppAdapter, type DiscordAppDeposit, isSignedBy, messageOf } from "./adapter.js";
import { type DiscordAppRefusal, DiscordAppUnreachable, refusal } from "./errors.js";
import { runDiscordApp } from "./run.js";
import type { DiscordAppCloud } from "./worker.js";

const KEY = "a".repeat(64);
const BOT = "111111111111111111";
const GUARDIAN = "222222222222222222";

function deposit(over: Partial<DiscordAppDeposit> = {}): DiscordAppDeposit {
  return {
    id: "333333333333333333",
    channelId: "444444444444444444",
    serverName: "",
    channelName: "Direct message",
    sender: { id: GUARDIAN, username: "ray", globalName: "Ray" },
    content: "hello",
    ts: "2026-11-20T10:00:00.000Z",
    ...over,
  };
}

function frame(body: unknown, key = KEY) {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  return { bytes, signature: createHmac("sha256", key).update(bytes).digest("hex") };
}

function adapter(sent: unknown[] = []) {
  const cloud = {
    send: (input: unknown) =>
      Effect.sync(() => {
        sent.push(input);
        return { id: `sent-${sent.length}` };
      }),
  } as unknown as DiscordAppCloud;
  return new DiscordAppAdapter({
    botId: BOT,
    botUsername: "Rome",
    depositKey: KEY,
    cloud,
  });
}

/** The messages a read found, failing the test on any other answer. */
function messagesOf(read: MailboxRead): Message[] {
  if (typeof read === "string") throw new Error(`read answered ${read}`);
  return read.messages;
}

/** Reads a frame and runs its events, as Connections does; its messages. */
async function take(bot: DiscordAppAdapter, bytes: Uint8Array, signature: string) {
  const read = bot.read(bytes, signature);
  if (typeof read === "string") throw new Error(`read answered ${read}`);
  for (const event of read.events ?? []) await settled(event);
  return read.messages;
}

describe("Rome's Discord bot, as a frame from its Worker reaches it", () => {
  it("checks the Worker's signature over the exact body", () => {
    const { bytes, signature } = frame(deposit());
    expect(isSignedBy(bytes, signature, KEY)).toBe(true);
    expect(isSignedBy(bytes, signature, "b".repeat(64))).toBe(false);
    expect(isSignedBy(bytes, "zz", KEY)).toBe(false);
  });

  it("names the space a message was said in: its server, a thread's too, or the direct messages", () => {
    const spaceOf = (over: Partial<DiscordAppDeposit>) =>
      messageOf(deposit(over), BOT, "Rome").where.space;
    expect(spaceOf({})).toBe("direct");
    expect(spaceOf({ serverId: "555555555555555555" })).toBe("555555555555555555");
    expect(spaceOf({ serverId: "555555555555555555", parentId: "666666666666666666" })).toBe(
      "555555555555555555",
    );
  });

  it("describes a direct message, a mention in a server and a thread as platform facts", () => {
    const direct = messageOf(deposit(), BOT, "Rome");
    expect(direct).toMatchObject({
      id: "333333333333333333",
      where: { chatId: "444444444444444444", kind: "direct" },
      sender: { accountId: GUARDIAN, name: "Ray", handle: "ray" },
      content: { text: "hello", attachments: [] },
      receivedBy: BOT,
      mentions: [],
    });
    expect(direct.where.name).toBeUndefined();

    const mention = messageOf(
      deposit({
        serverId: "555555555555555555",
        serverName: "Lab",
        channelName: "general",
        content: `<@${BOT}> find flights`,
        referencedMessageId: "666666666666666666",
      }),
      BOT,
      "Rome",
    );
    expect(mention).toMatchObject({
      where: { kind: "group", name: "general" },
      content: { text: "@Rome find flights" },
      mentions: [BOT],
      replyTo: { messageId: "666666666666666666" },
    });

    const thread = messageOf(
      deposit({ serverId: "5", parentId: "777777777777777777" }),
      BOT,
      "Rome",
    );
    expect(thread.where.thread).toEqual({ parentChatId: "777777777777777777" });
  });

  it("reports the server's installation for a person writing in a server chat, and none otherwise", () => {
    const INSTALLATION = "0b9f4c1e-7d2a-4a55-9c3e-2f1b8d6a7e10";
    const inServer = { serverId: "555555555555555555", installationId: INSTALLATION };
    expect(messageOf(deposit(inServer), BOT, "Rome").sender.installation).toBe(INSTALLATION);
    // A direct message belongs to no server, whatever the body says.
    expect(
      messageOf(deposit({ installationId: INSTALLATION }), BOT, "Rome").sender,
    ).not.toHaveProperty("installation");
    // A bot belongs to none.
    expect(
      messageOf(deposit({ ...inServer, sender: { id: BOT, username: "rome" } }), BOT, "Rome")
        .sender,
    ).not.toHaveProperty("installation");
    // A Worker that names no binding reports none.
    expect(
      messageOf(deposit({ serverId: "555555555555555555" }), BOT, "Rome").sender,
    ).not.toHaveProperty("installation");
  });

  it("carries the sender's avatar when the Worker sends its hash, and none from an older Worker", () => {
    const hash = "0123456789abcdef0123456789abcdef";
    const withAvatar = deposit({ sender: { id: GUARDIAN, username: "ray", avatar: hash } });
    expect(messageOf(withAvatar, BOT, "Rome").sender.avatarUrl).toBe(
      `https://cdn.discordapp.com/avatars/${GUARDIAN}/${hash}.png?size=64`,
    );
    // No avatar set: the default one Discord itself shows.
    const none = deposit({ sender: { id: GUARDIAN, username: "ray", avatar: null } });
    expect(messageOf(none, BOT, "Rome").sender.avatarUrl).toMatch(
      /^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/[0-5]\.png$/,
    );
    expect(messageOf(deposit(), BOT, "Rome").sender).not.toHaveProperty("avatarUrl");
  });

  it("hands the original sender to Rome and acknowledges it", async () => {
    const bot = adapter();
    const { bytes, signature } = frame(deposit());
    const delivered = messagesOf(bot.read(bytes, signature));
    expect(delivered[0]?.sender.accountId).toBe(GUARDIAN);
    expect(delivered.map((message) => message.id)).toEqual(["333333333333333333"]);
  });

  it("accepts a legacy worker's author without promoting it to guardian", async () => {
    const bot = adapter();
    const { sender, ...rest } = deposit();
    const legacy = frame({ ...rest, author: sender });
    const delivered = messagesOf(bot.read(legacy.bytes, legacy.signature));
    expect(delivered[0]?.sender.accountId).toBe(GUARDIAN);
  });

  it("carries the deposit's installation through read, in the current and the legacy shape", async () => {
    const INSTALLATION = "0b9f4c1e-7d2a-4a55-9c3e-2f1b8d6a7e10";
    const body = deposit({ serverId: "555555555555555555", installationId: INSTALLATION });
    const current = frame(body);
    const now = messagesOf(adapter().read(current.bytes, current.signature));
    expect(now[0]?.sender.installation).toBe(INSTALLATION);

    const { sender, ...rest } = body;
    const legacy = frame({ ...rest, author: sender });
    const old = messagesOf(adapter().read(legacy.bytes, legacy.signature));
    expect(old[0]?.sender.installation).toBe(INSTALLATION);
  });

  it("leaves a frame it did not sign to another connection, and rejects one that is no message", async () => {
    const bot = adapter();
    const { bytes } = frame(deposit());
    expect(bot.read(bytes, "0".repeat(64))).toBe("not_mine");
    const junk = frame({ hello: "world" });
    expect(bot.read(junk.bytes, junk.signature)).toBe("rejected");
  });

  it("posts a long answer in parts of 2000 characters, the first replying to the message", async () => {
    const sent: Array<{ content: string; replyTo?: string }> = [];
    const bot = adapter(sent);
    const text = `${"a".repeat(1990)}\n${"b".repeat(100)}`;
    const receipt = await runDiscordApp(
      bot.send("444444444444444444" as ChatId, {
        text,
        replyToMessageId: "333333333333333333",
      }),
    );
    expect(sent.map((part) => part.content.length)).toEqual([1990, 100]);
    expect(sent[0]?.replyTo).toBe("333333333333333333");
    expect(sent[1]?.replyTo).toBeUndefined();
    expect(receipt).toEqual({ chatId: "444444444444444444", messageId: "sent-1" });
  });

  it("refuses a file, which the Worker cannot post", async () => {
    const send = rs.fn();
    const bot = new DiscordAppAdapter({
      botId: BOT,
      botUsername: "Rome",
      depositKey: KEY,
      cloud: { send } as unknown as DiscordAppCloud,
    });
    await expect(
      runDiscordApp(
        bot.send(
          "4" as ChatId,
          {
            text: "here",
            attachments: [{ type: "document", path: "/tmp/a.txt" }],
          } as never,
        ),
      ),
    ).rejects.toThrow("no attachments");
    expect(send).not.toHaveBeenCalled();
  });

  it("shows typing and reacts through the Worker, refusing a message id that is not Discord's", async () => {
    const calls: unknown[] = [];
    const bot = new DiscordAppAdapter({
      botId: BOT,
      botUsername: "Rome",
      depositKey: KEY,
      cloud: {
        typing: (channelId: string) => Effect.sync(() => calls.push(["typing", channelId])),
        react: (input: unknown) => Effect.sync(() => calls.push(["react", input])),
        unreact: (input: unknown) => Effect.sync(() => calls.push(["unreact", input])),
      } as unknown as DiscordAppCloud,
    });
    await runDiscordApp(bot.showTyping("444444444444444444" as ChatId));
    await runDiscordApp(bot.react("444444444444444444" as ChatId, "333333333333333333", "👍"));
    await runDiscordApp(bot.unreact("444444444444444444" as ChatId, "333333333333333333", "👀"));
    expect(calls).toEqual([
      ["typing", "444444444444444444"],
      ["react", { channelId: "444444444444444444", messageId: "333333333333333333", emoji: "👍" }],
      [
        "unreact",
        { channelId: "444444444444444444", messageId: "333333333333333333", emoji: "👀" },
      ],
    ]);
    await expect(runDiscordApp(bot.react("4" as ChatId, "not-an-id", "👍"))).rejects.toThrow(
      "not a Discord message id",
    );
  });
});

describe("a Discord account a person connected, as the Worker deposits it", () => {
  const link = {
    kind: "account",
    personId: "person-1",
    account: {
      id: GUARDIAN,
      username: "ray",
      globalName: "Ray",
      avatar: "0123456789abcdef0123456789abcdef",
    },
  };

  function linking(answer: string | null, calls: unknown[] = []) {
    const cloud = {
      openDirect: (userId: string) =>
        Effect.sync(() => {
          calls.push(["open", userId]);
          return "555555555555555555";
        }),
      send: (input: unknown) =>
        Effect.sync(() => {
          calls.push(["send", input]);
          return { id: "sent" };
        }),
    } as unknown as DiscordAppCloud;
    return new DiscordAppAdapter({
      botId: BOT,
      botUsername: "Rome",
      depositKey: KEY,
      cloud,
      accountLinked: async (taken) => {
        calls.push(["linked", taken]);
        return answer;
      },
    });
  }

  it("hands the link on, never as a message, and sends the account the answer", async () => {
    const calls: unknown[] = [];
    const bot = linking("connected", calls);
    const { bytes, signature } = frame(link);
    expect(await take(bot, bytes, signature)).toEqual([]);
    expect(calls).toEqual([
      [
        "linked",
        {
          personId: "person-1",
          userId: GUARDIAN,
          username: "ray",
          globalName: "Ray",
          avatarUrl: `https://cdn.discordapp.com/avatars/${GUARDIAN}/0123456789abcdef0123456789abcdef.png?size=64`,
        },
      ],
      ["open", GUARDIAN],
      ["send", { channelId: "555555555555555555", content: "connected" }],
    ]);
  });

  it("sends nothing when there is nothing to say, and acknowledges a refused direct message", async () => {
    const quiet: unknown[] = [];
    const { bytes, signature } = frame(link);
    expect(await take(linking(null, quiet), bytes, signature)).toEqual([]);
    expect(quiet).toHaveLength(1);
    const cloud = {
      openDirect: () =>
        Effect.fail(new DiscordAppUnreachable({ message: "Discord refused", cause: null })),
    } as unknown as DiscordAppCloud;
    const refused = new DiscordAppAdapter({
      botId: BOT,
      botUsername: "Rome",
      depositKey: KEY,
      cloud,
      accountLinked: async () => "connected",
    });
    expect(await take(refused, bytes, signature)).toEqual([]);
  });

  it("names Discord's default avatar for an account that set none", async () => {
    const calls: unknown[] = [];
    const { bytes, signature } = frame({ ...link, account: { id: GUARDIAN, avatar: null } });
    await take(linking(null, calls), bytes, signature);
    expect((calls[0] as [string, { avatarUrl: string }])[1].avatarUrl).toBe(
      `https://cdn.discordapp.com/embed/avatars/${(BigInt(GUARDIAN) >> 22n) % 6n}.png`,
    );
  });

  it("refuses an unsigned link and one that names no account", async () => {
    const calls: unknown[] = [];
    const bot = linking("connected", calls);
    const unsigned = frame(link, "b".repeat(64));
    expect(bot.read(unsigned.bytes, unsigned.signature)).toBe("not_mine");
    const broken = frame({ ...link, account: { id: "not-an-id" } });
    expect(bot.read(broken.bytes, broken.signature)).toBe("rejected");
    const unknownKind = frame({ ...link, kind: "other" });
    expect(bot.read(unknownKind.bytes, unknownKind.signature)).toBe("rejected");
    expect(calls).toEqual([]);
  });
});

describe("Rome's Discord bot, as it reads a chat's history through its Worker", () => {
  const SERVER = "555555555555555555";
  const CHANNEL = "444444444444444444";
  const VIEW_AND_HISTORY = String((1n << 10n) | (1n << 16n));

  function wire(id: string, authorId: string, content: string, over: object = {}) {
    return {
      id,
      type: 0,
      channel_id: CHANNEL,
      content,
      timestamp: "2026-12-03T10:44:00.000Z",
      author: { id: authorId, username: authorId === BOT ? "Rome" : "ray", global_name: null },
      ...over,
    };
  }

  function reading(permissions: string, messages: unknown[]) {
    const calls: string[] = [];
    const cloud = {
      get: (route: string, query?: URLSearchParams) =>
        Effect.suspend((): Effect.Effect<unknown, DiscordAppRefusal> => {
          calls.push(query ? `${route}?${query}` : route);
          if (route === `/channels/${CHANNEL}`) {
            return Effect.succeed({ id: CHANNEL, type: 0, name: "general", guild_id: SERVER });
          }
          if (route === `/guilds/${SERVER}`) {
            return Effect.succeed({ owner_id: GUARDIAN, roles: [{ id: SERVER, permissions }] });
          }
          if (route === `/guilds/${SERVER}/members/${BOT}`) return Effect.succeed({ roles: [] });
          if (route === `/channels/${CHANNEL}/messages`) return Effect.succeed(messages);
          return Effect.fail(refusal("http_404", 404));
        }),
    } as unknown as DiscordAppCloud;
    const bot = new DiscordAppAdapter({ botId: BOT, botUsername: "Rome", depositKey: KEY, cloud });
    return { bot, calls };
  }

  it("reads what was said before a mention, the bot's own words as outbound", async () => {
    const { bot, calls } = reading(VIEW_AND_HISTORY, [
      wire("900000000000000003", BOT, "What would you like my opinion on?"),
      wire("900000000000000002", GUARDIAN, `<@${BOT}> what's your opinion?`, {
        mentions: [{ id: BOT, username: "Rome" }],
      }),
      wire("900000000000000001", GUARDIAN, "Who is connecting GitHub?"),
    ]);
    const read = await runDiscordApp(bot.readHistory(CHANNEL as ChatId, { limit: 15 }));
    expect(read.map((message) => [message.direction, message.text])).toEqual([
      ["outbound", "What would you like my opinion on?"],
      ["inbound", "@Rome what's your opinion?"],
      ["inbound", "Who is connecting GitHub?"],
    ]);
    expect(read[2]).toMatchObject({ messageId: "900000000000000001", senderDisplayName: "ray" });
    expect(calls).toContain(`/channels/${CHANNEL}/messages?limit=100`);
  });

  it("pages back by message id, so a reader can ask for more than one page", async () => {
    const { bot, calls } = reading(VIEW_AND_HISTORY, [
      wire("900000000000000001", GUARDIAN, "earlier"),
    ]);
    await runDiscordApp(
      bot.readHistory(CHANNEL as ChatId, { limit: 5, olderThan: "900000000000000002" }),
    );
    expect(calls).toContain(`/channels/${CHANNEL}/messages?limit=100&before=900000000000000002`);
  });

  it("refuses a chat whose history the bot may not read, rather than answer it empty", async () => {
    const { bot, calls } = reading(String(1n << 10n), []);
    await expect(runDiscordApp(bot.readHistory(CHANNEL as ChatId, { limit: 15 }))).rejects.toThrow(
      "needs View Channel and Read Message History",
    );
    expect(calls.some((call) => call.includes("/messages"))).toBe(false);
  });
});

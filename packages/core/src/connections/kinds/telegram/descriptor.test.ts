// The Telegram descriptor. Two layers under test:
//   1. descriptor shape — pure, no transport.
//   2. fault mapping through a REAL grammy Bot: a local transformer fake
//      (same seam as test/kit/fake-telegram.ts) answers getMe/getUpdates/
//      sendMessage with canned wire JSON, so grammy's own client turns an
//      { ok: false, error_code } into a real GrammyError. We assert those
//      surface as CredentialRejected{ grant: "bot" } (401) or Disconnected
//      (network), and drive the send-401 → renew-once-then-degrade flow
//      end-to-end over the real ConnectionRegistry.

import { afterEach, describe, expect, it } from "@rstest/core";
import { channelMessageOf } from "../../../chats/connected-accounts/channel-message.js";
import { fakeKit, driven, type DrivenTalker } from "../../test-fixtures.js";
import type { ChatId, ChannelMessage } from "@rome-os/app-runtime";
import { Bot, type Transformer } from "grammy";
import type { Update, UserFromGetMe } from "grammy/types";
import { createTestDb } from "../../../test/db.js";
import { CredentialRejected, Disconnected } from "../../errors.js";
import { DrizzleConnectionsRepository } from "../../repository-db.js";
import { ConnectionRegistry } from "../../registry.js";
import type { Connection } from "../../types.js";
import { makeTelegramDescriptor, telegramMessaging } from "./descriptor.js";
import { type ReceiveFault } from "../../messaging/adapter.js";
import { hearAll, sendTo } from "../../../test/fake-connections.js";
import { describeMessagingAdapter } from "../../../test/messaging-adapter-suite.js";

// A fresh drizzle-backed connections repository per test;
// opened DBs are closed after each test.
const openDbs: Array<() => void> = [];
afterEach(() => {
  while (openDbs.length) openDbs.pop()?.();
});
function makeLedger(): DrizzleConnectionsRepository {
  const { db, close } = createTestDb();
  openDbs.push(close);
  return new DrizzleConnectionsRepository(db);
}

// A macrotask flush: lets the registry's async `void handle…` fault flows
// (renew-once-then-degrade over the ledger) settle before assertions run.
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

const BOT_INFO: UserFromGetMe = {
  id: 424242,
  is_bot: true,
  first_name: "FaultBot",
  username: "fault_bot",
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
};

type Answer =
  | { ok: true; result: unknown }
  | { ok: false; error_code: number; description: string };

/**
 * A configurable grammy transport fake wired through the transformer seam.
 * `getMe`/`getUpdates`/`sendMessage` each consult an overridable responder so a
 * test can inject a 401 (→ GrammyError) or a thrown network error (→ HttpError).
 * With `skipInit: true`, `botInfo` is passed so `bot.init()` never calls getMe
 * (the happy-path start); otherwise init runs getMe against the fake.
 */
class FaultBotFactory {
  /** Tokens seen, in construction order. */
  readonly tokens: string[] = [];
  /** Recorded outbound send-family calls. */
  readonly sent: Array<{ method: string; payload: Record<string, unknown> }> = [];

  private bot?: Bot;
  private polling = false;
  private pollingWaiters: (() => void)[] = [];
  private nextUpdateId = 1;

  /** Overridable responders. Default: happy path. */
  getMe: (signal?: AbortSignal) => Answer | Promise<Answer> = () => ({
    ok: true,
    result: BOT_INFO,
  });
  /** When set, getMe throws (→ grammy HttpError, a non-auth transport failure). */
  getMeThrow: (() => Error) | null = null;
  sendMessage: () => Answer = () => ({
    ok: true,
    result: { message_id: 1, date: 0, chat: { id: 0, type: "private", first_name: "c" } },
  });
  /** When set, getUpdates answers with this error JSON (→ GrammyError). */
  getUpdatesError: (() => Answer) | null = null;

  constructor(private readonly skipInit: boolean) {}

  readonly createBot = (token: string): Bot => {
    this.tokens.push(token);
    const bot = this.skipInit ? new Bot(token, { botInfo: BOT_INFO }) : new Bot(token);
    bot.api.config.use(((_prev: unknown, method: string, payload: unknown, signal?: AbortSignal) =>
      this.answer(method, payload, signal)) as unknown as Transformer);
    this.bot = bot;
    return bot;
  };

  private async answer(method: string, payload: unknown, signal?: AbortSignal): Promise<Answer> {
    switch (method) {
      case "getMe":
        if (this.getMeThrow) throw this.getMeThrow();
        return this.getMe(signal);
      case "deleteWebhook":
        return { ok: true, result: true };
      case "getUpdates":
        return this.longPoll(signal);
      case "sendMessage": {
        this.sent.push({ method, payload: payload as Record<string, unknown> });
        return this.sendMessage();
      }
      default:
        return { ok: true, result: true };
    }
  }

  private longPoll(signal?: AbortSignal): Promise<Answer> {
    // The offset-confirming final getUpdates (no signal) resolves immediately.
    if (!signal) return Promise.resolve({ ok: true, result: [] });
    if (this.getUpdatesError) return Promise.resolve(this.getUpdatesError());
    this.polling = true;
    this.pollingWaiters.splice(0).forEach((wake) => wake());
    return new Promise((_resolve, reject) => {
      const abort = () => {
        this.polling = false;
        const err = new Error("getUpdates aborted");
        err.name = "AbortError";
        reject(err);
      };
      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  get isPolling(): boolean {
    return this.polling;
  }

  get closed(): boolean {
    return !this.polling;
  }

  untilPolling(): Promise<void> {
    if (this.polling) return Promise.resolve();
    return new Promise((resolve) => this.pollingWaiters.push(resolve));
  }

  async emitUpdate(update: Record<string, unknown>): Promise<void> {
    if (!this.bot || !this.polling) throw new Error("not polling");
    await this.bot.handleUpdate({ update_id: this.nextUpdateId++, ...update } as unknown as Update);
  }
}

/** Build a real registry with the telegram descriptor over the given factory. */
function setup(factory: FaultBotFactory): ConnectionRegistry {
  const registry = new ConnectionRegistry({ repository: makeLedger() });
  registry.register(makeTelegramDescriptor({ createBot: factory.createBot }), {
    messaging: telegramMessaging({ createBot: factory.createBot }),
  });
  return registry;
}

const validCred = () => ({ material: { token: "bot-token" }, expiresAt: "never" as const });

describe("telegram descriptor shape", () => {
  it("exposes an awaitable stop() and forwards saveIncomingAttachments", () => {
    const factory = new FaultBotFactory(true);
    const messaging = telegramMessaging({ createBot: factory.createBot });
    const talker = driven(messaging.createClient(validCred(), fakeKit().kit));
    // stop() returns the adapter's drain promise so registry.stopAll can await
    // grammy's bot.stop() letting in-flight sends / the long-poll finish.
    talker.start(
      () => {},
      () => {},
    );
    const stopped = talker.stop();
    expect(stopped).toBeInstanceOf(Promise);
    const message = {
      channel: "telegram",
      direction: "inbound",
      messageId: "message-1",
      chatId: "999" as ChatId,
      senderId: "111",
      text: "hi",
      attachments: [],
      timestamp: new Date(),
    } satisfies ChannelMessage;
    void talker.attachments?.save(message);
    return stopped as Promise<void>;
  });

  it("reports needs-auth for talk before the bot grant is granted", async () => {
    const factory = new FaultBotFactory(true);
    const registry = setup(factory);
    const conn = await registry.connect("telegram");
    expect(conn.status().chat).toEqual({ state: "needs-auth", missingGrants: ["bot"] });
    expect(conn.isUnlocked("chat")).toBe(false);
  });

  it("unlocks talk once the bot grant is imported and delivers inbound", async () => {
    const factory = new FaultBotFactory(true);
    const registry = setup(factory);
    const conn = await registry.connect("telegram");
    await registry.giveGrant(conn.connectionKind, conn.id, "bot", validCred());

    expect(conn.status().chat).toEqual({ state: "unlocked" });
    const received: string[] = [];
    expect(conn.isUnlocked("chat")).toBe(true);
    hearAll(registry, async (msg) => {
      received.push(`${msg.where.chatId}:${msg.content.text}`);
      return;
    });
    await factory.untilPolling();
    await factory.emitUpdate({
      message: {
        message_id: 7,
        date: 1700000000,
        text: "hi",
        from: { id: 111, is_bot: false, first_name: "Alice" },
        chat: { id: 999, type: "private" },
      },
    });
    expect(received).toEqual(["999:hi"]);

    await sendTo(conn, "999" as ChatId, { text: "yo" });
    expect(factory.sent).toEqual([
      { method: "sendMessage", payload: { chat_id: "999", text: "yo", parse_mode: "HTML" } },
    ]);
  });
});

describe("telegram inbound delivery", () => {
  it("delivers the transport's message as apps receive it, field for field", async () => {
    const factory = new FaultBotFactory(/* skipInit */ true);
    const messaging = telegramMessaging({ createBot: factory.createBot });
    const talker = driven(messaging.createClient(validCred(), fakeKit().kit));
    const delivered: unknown[] = [];
    talker.start(
      (msg) => void delivered.push(channelMessageOf(msg, "telegram")),
      () => {},
    );
    await factory.untilPolling();

    // A group message that mentions the bot, replies to an earlier message and
    // carries a document, so every optional field Telegram sets is present.
    const message = {
      message_id: 7,
      date: 1700000000,
      text: "@fault_bot see this",
      entities: [{ type: "mention", offset: 0, length: 10 }],
      from: { id: 111, is_bot: false, first_name: "Alice", last_name: "Smith", username: "alice" },
      chat: { id: -555, type: "supergroup", title: "Team" },
      reply_to_message: {
        message_id: 5,
        date: 1699999999,
        chat: { id: -555, type: "supergroup", title: "Team" },
      },
      document: {
        file_id: "doc-1",
        file_unique_id: "u1",
        file_name: "a.pdf",
        mime_type: "application/pdf",
      },
    };
    await factory.emitUpdate({ message });

    expect(delivered).toStrictEqual([
      {
        channel: "telegram",
        direction: "inbound",
        messageId: "7",
        chatId: "-555",
        senderId: "111",
        senderDisplayName: "Alice Smith",
        senderUsername: "alice",
        text: "@fault_bot see this",
        attachments: [
          {
            type: "document",
            url: "doc-1",
            mimeType: "application/pdf",
            fileName: "a.pdf",
            caption: undefined,
          },
        ],
        timestamp: new Date(1700000000 * 1000),
        replyTo: { messageId: "5" },
        thread: { kind: "group", name: "Team" },
        addressing: "mention",
        raw: message,
      },
    ]);
    await talker.stop();
  });
});

// A direct-Talker harness for the raw start()/fault() contract, bypassing the
// registry so we observe exactly what the builder reports.
function buildTalker(factory: FaultBotFactory): {
  talker: DrivenTalker;
  faults: ReceiveFault[];
  start: () => void;
} {
  const messaging = telegramMessaging({ createBot: factory.createBot });
  const talker = driven(messaging.createClient(validCred(), fakeKit().kit));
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

describe("telegram Talker fault mapping", () => {
  it("maps a 401 at start (getMe/init) to CredentialRejected{ grant: 'bot' }", async () => {
    const factory = new FaultBotFactory(/* skipInit */ false);
    factory.getMe = () => ({ ok: false, error_code: 401, description: "Unauthorized" });
    const h = buildTalker(factory);

    h.start();
    await flush();

    expect(h.faults).toHaveLength(1);
    expect(h.faults[0]).toBeInstanceOf(CredentialRejected);
    expect((h.faults[0] as CredentialRejected).grant).toBe("bot");
  });

  it("maps a 401 from the getUpdates poll to CredentialRejected{ grant: 'bot' }", async () => {
    const factory = new FaultBotFactory(/* skipInit */ true);
    factory.getUpdatesError = () => ({ ok: false, error_code: 401, description: "Unauthorized" });
    const h = buildTalker(factory);

    h.start();
    await flush();

    expect(h.faults).toHaveLength(1);
    expect(h.faults[0]).toBeInstanceOf(CredentialRejected);
    expect((h.faults[0] as CredentialRejected).grant).toBe("bot");
  });

  it("starts no poll when it is stopped while Telegram still checks the token", async () => {
    const factory = new FaultBotFactory(/* skipInit */ false);
    let answer!: (answer: Answer) => void;
    let asked: AbortSignal | undefined;
    factory.getMe = (signal) => {
      asked = signal;
      return new Promise((resolve) => (answer = resolve));
    };
    const h = buildTalker(factory);
    h.start();
    await flush();
    await h.talker.stop();
    // Without this, grammy goes on asking after a failure.
    expect(asked?.aborted).toBe(true);
    answer({ ok: true, result: BOT_INFO });
    await flush();
    expect(factory.isPolling).toBe(false);
    expect(h.faults).toEqual([]);
  });

  it("maps a network failure to Disconnected (not a credential fault)", async () => {
    // A transport failure at init (getMe) — grammy wraps a thrown transformer
    // error as HttpError, NOT a 401 GrammyError, so bot.init() rejects
    // terminally and routeFault sees a non-auth error.
    const factory = new FaultBotFactory(/* skipInit */ false);
    factory.getMeThrow = () => new Error("ECONNRESET");
    const h = buildTalker(factory);

    h.start();
    await flush();

    expect(h.faults).toHaveLength(1);
    expect(h.faults[0]).toBeInstanceOf(Disconnected);
    expect(h.faults[0]).not.toBeInstanceOf(CredentialRejected);
  });

  it("throws CredentialRejected{ grant: 'bot' } from send() on a 401", async () => {
    const factory = new FaultBotFactory(/* skipInit */ true);
    factory.sendMessage = () => ({ ok: false, error_code: 401, description: "Unauthorized" });
    const h = buildTalker(factory);
    h.start();

    const addr = "999" as ChatId;
    await expect(h.talker.send(addr, { text: "hi" })).rejects.toBeInstanceOf(CredentialRejected);
    await expect(h.talker.send(addr, { text: "hi" })).rejects.toMatchObject({ grant: "bot" });
  });

  it("passes a rate limit on send() on as it is, not as a refused credential", async () => {
    const factory = new FaultBotFactory(/* skipInit */ true);
    factory.sendMessage = () => ({ ok: false, error_code: 429, description: "Too Many Requests" });
    const h = buildTalker(factory);
    h.start();

    const sent = h.talker.send("999" as ChatId, { text: "hi" });
    await expect(sent).rejects.toMatchObject({ error_code: 429 });
    await expect(sent).rejects.not.toBeInstanceOf(CredentialRejected);
  });
});

describe("telegram send-401 drives renew-once-then-degrade", () => {
  it("relocks talk after a send() 401 (a pasted grant's renew is refused)", async () => {
    const factory = new FaultBotFactory(/* skipInit */ true);
    factory.sendMessage = () => ({ ok: false, error_code: 401, description: "Unauthorized" });
    const registry = setup(factory);
    const conn = await registry.connect("telegram");
    await registry.giveGrant(conn.connectionKind, conn.id, "bot", validCred());

    expect(conn.status().chat).toEqual({ state: "unlocked" });
    // The send() 401 surfaces to the caller as CredentialRejected AND triggers
    // the async grant flow: pasted().renew() → refused → degrade "bot".
    await expect(sendTo(conn, "999" as ChatId, { text: "hi" })).rejects.toBeInstanceOf(
      CredentialRejected,
    );
    await flush();

    // Talk relocked; bot grant degraded (a pasted grant cannot renew).
    expect(conn.isUnlocked("chat")).toBe(false);
    expect(conn.status().chat).toEqual({ state: "needs-auth", missingGrants: ["bot"] });
    expect(conn.auth.grants().bot).toBe("degraded");

    // Re-importing a credential re-unlocks talk (fix path).
    let reUnlocked: Connection | null = null;
    registry.onUnlocked("chat", (c) => {
      reUnlocked = c;
    });
    await registry.giveGrant(conn.connectionKind, conn.id, "bot", {
      material: { token: "fresh-token" },
      expiresAt: "never",
    });
    expect(conn.status().chat).toEqual({ state: "unlocked" });
    expect(reUnlocked).not.toBeNull();
  });
});

describeMessagingAdapter("telegram", () => {
  const factory = new FaultBotFactory(true);
  let id = 0;
  return {
    descriptor: makeTelegramDescriptor({ createBot: factory.createBot }),
    messaging: telegramMessaging({ createBot: factory.createBot }),
    credential: validCred(),
    profile: { botId: "424242", botUsername: "fault_bot" },
    chatId: "999" as ChatId,
    heardIn: { chatId: "999", accountId: "111" },
    say: async (text) => {
      await factory.untilPolling();
      await factory.emitUpdate({
        message: {
          message_id: ++id,
          date: 1700000000,
          text,
          from: { id: 111, is_bot: false, first_name: "Alice" },
          chat: { id: 999, type: "private" },
        },
      });
    },
    sent: () =>
      factory.sent.map(({ payload }) => ({
        to: String(payload.chat_id),
        text: String(payload.text),
      })),
    closed: () => factory.closed,
  };
});

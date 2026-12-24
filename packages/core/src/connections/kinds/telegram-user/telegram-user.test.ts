import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { channelMessageOf } from "../../../chats/connected-accounts/channel-message.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { settled } from "../../actor/messaging-client.js";
import type { Message } from "../../messaging/message.js";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import type { ChannelMessage, ChatId } from "@rome-os/app-runtime";
import { Api, type TelegramClient } from "telegram";
import {
  type ApiCredentials,
  signInWithPassword,
  type UserPasswordAuthParams,
} from "telegram/client/auth.js";
import { returnBigInt } from "telegram/Helpers.js";
import { telegramUserLogin, TelegramUserAdapter } from "./telegram-user.js";

// The login runs GramJS's own password loop over a client that dials nothing,
// so a wrong password ends as it does with Telegram.

describe("TelegramUserLogin.submitPassword", () => {
  it("asks Telegram once about a wrong 2FA password", async () => {
    const invoke = rs.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      throw new Error("PASSWORD_HASH_INVALID");
    });
    const client = {
      signInWithPassword: async (app: ApiCredentials, params: UserPasswordAuthParams) => {
        expect(await params.password?.()).toBe("bad-password");
        return signInWithPassword({ invoke } as unknown as TelegramClient, app, params);
      },
    };

    const login = telegramUserLogin(
      client as unknown as Parameters<typeof telegramUserLogin>[0],
      { save: () => "" },
      { apiId: 12345, apiHash: "hash-secret" },
    );

    await expect(Effect.runPromise(login.submitPassword("bad-password"))).rejects.toMatchObject({
      message: "PASSWORD_HASH_INVALID",
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});

// The adapter's GramJS client is swapped for a fake, and real
// `Api.Message` objects stand in for what GramJS hands the NewMessage handler,
// so the `instanceof Api.Message` guard on `raw` runs for real. Profile paths
// resolve through HOME/ROME_PROFILE env scoping.

const SETTINGS = {
  apiId: 12345,
  apiHash: "hash-secret",
  sessionString: "",
  phoneNumber: "+10000000000",
  userId: "42",
  username: "@me",
  displayName: "Me",
  connectedAt: "2026-01-01T00:00:00.000Z",
};

/** A channel post from user 111 that replies to message 5 and carries a PDF. */
function documentMessage(overrides: { out?: boolean; peerId?: Api.TypePeer } = {}): Api.Message {
  return new Api.Message({
    id: 7,
    peerId: new Api.PeerChannel({ channelId: returnBigInt(555) }),
    fromId: new Api.PeerUser({ userId: returnBigInt(111) }),
    date: 1_700_000_000,
    message: "see this",
    replyTo: new Api.MessageReplyHeader({ replyToMsgId: 5 }),
    media: new Api.MessageMediaDocument({
      document: new Api.Document({
        id: returnBigInt(1),
        accessHash: returnBigInt(2),
        fileReference: Buffer.alloc(0),
        date: 1_700_000_000,
        mimeType: "application/pdf",
        size: returnBigInt(4),
        dcId: 1,
        attributes: [new Api.DocumentAttributeFilename({ fileName: "a.pdf" })],
      }),
    }),
    ...overrides,
  });
}

describe("TelegramUserAdapter", () => {
  let adapter: TelegramUserAdapter;
  let internals: {
    client: unknown;
  };
  let sandboxHome: string;

  beforeEach(async () => {
    sandboxHome = await mkdtemp(join(tmpdir(), "rome-telegram-user-"));
    rs.stubEnv("HOME", sandboxHome);
    rs.stubEnv("ROME_PROFILE", "telegram-user-test");
    adapter = new TelegramUserAdapter(SETTINGS);
    internals = adapter as unknown as typeof internals;
  });

  afterEach(async () => {
    rs.unstubAllEnvs();
    await rm(sandboxHome, { recursive: true, force: true });
  });

  /** Has the adapter listen, and gives what GramJS calls with each message. */
  function listening(deliver: (message: Message) => void) {
    const addEventHandler = rs.fn();
    internals.client = { addEventHandler };
    adapter.listen(deliver);
    return addEventHandler.mock.calls[0]![0] as (event: { message: Api.Message }) => void;
  }

  it("emits an inbound message as a ChannelMessage, field for field", async () => {
    const delivered: ChannelMessage[] = [];
    const arrive = listening((msg) => delivered.push(channelMessageOf(msg, "telegram_user")));
    const message = documentMessage();
    arrive({ message });

    expect(delivered).toStrictEqual([
      {
        channel: "telegram_user",
        direction: "inbound",
        messageId: "7",
        chatId: "-100555",
        senderId: "111",
        text: "see this",
        attachments: [{ type: "document" }],
        timestamp: new Date(1_700_000_000_000),
        replyTo: { messageId: "5" },
        thread: { kind: "group" },
        raw: message,
      },
    ]);
    expect(delivered[0]?.raw).toBe(message);
  });

  it("reports a message in a private chat as direct", async () => {
    const delivered: ChannelMessage[] = [];
    const arrive = listening((msg) => delivered.push(channelMessageOf(msg, "telegram_user")));
    const message = documentMessage({ peerId: new Api.PeerUser({ userId: returnBigInt(111) }) });
    arrive({ message });

    expect(delivered[0]?.thread).toEqual({ kind: "dm" });
  });

  it("answers a send with the conversation and the sent message id", async () => {
    const sendMessage = rs.fn().mockResolvedValue({ id: 99 });
    internals.client = { sendMessage };

    await expect(settled(adapter.send("123" as ChatId, { text: "hi" }))).resolves.toStrictEqual({
      chatId: "123",
      messageId: "99",
    });
    expect(sendMessage).toHaveBeenCalledWith(123, { message: "hi", replyTo: undefined });
  });

  it("sends a long text as several messages of at most 4096 characters, the first quoting", async () => {
    let id = 0;
    const sendMessage = rs.fn().mockImplementation(async () => ({ id: ++id }));
    internals.client = { sendMessage };
    const paragraph = "word ".repeat(400).trim();
    const text = [paragraph, paragraph, paragraph, "| A | B |\n| - | - |\n| 1 | 2 |"].join("\n\n");

    await expect(
      settled(adapter.send("123" as ChatId, { text, replyToMessageId: "7" })),
    ).resolves.toStrictEqual({ chatId: "123", messageId: "1" });
    const sent = sendMessage.mock.calls.map(
      ([, options]) => options as { message: string; replyTo?: number },
    );
    expect(sent.length).toBeGreaterThan(1);
    for (const { message } of sent) expect(message.length).toBeLessThanOrEqual(4096);
    expect(sent.map(({ replyTo }) => replyTo)).toEqual([7, ...sent.slice(1).map(() => undefined)]);
    expect(sent.at(-1)?.message).toContain("- A: 1 · B: 2");
  });

  it("answers an attachment-only send with no message id", async () => {
    internals.client = { sendMessage: rs.fn().mockResolvedValue({ id: 1 }) };
    const file = join(sandboxHome, "a.pdf");
    await writeFile(file, "%PDF-1.4");

    await expect(
      settled(
        adapter.send("123" as ChatId, {
          attachments: [{ type: "document", source: file }],
        }),
      ),
    ).resolves.toStrictEqual({ chatId: "123" });
  });

  describe("saveIncomingAttachments", () => {
    function inbound(raw?: unknown): ChannelMessage {
      return {
        channel: "telegram_user",
        direction: "inbound",
        messageId: "7",
        chatId: "-100555" as ChatId,
        senderId: "111",
        text: "",
        attachments: [{ type: "document" }],
        timestamp: new Date(1_700_000_000_000),
        ...(raw === undefined ? {} : { raw }),
      };
    }

    it("downloads the media from the Api.Message in raw", async () => {
      const body = Buffer.from("%PDF");
      const downloadMedia = rs.fn().mockResolvedValue(body);
      internals.client = { downloadMedia };
      const message = documentMessage();

      const attachments = await adapter.saveIncomingAttachments(inbound(message));

      expect(downloadMedia).toHaveBeenCalledWith(message, expect.any(Object));
      expect(attachments).toHaveLength(1);
      expect(attachments[0]?.mimeType).toBe("application/pdf");
      expect(attachments[0]?.fileName).toBe("a.pdf");
      expect(attachments[0]?.localPath).toContain(sandboxHome);
      // The chat's folder names it uniquely: the leading "-" the path drops
      // leaves a hash of the id, so "100555" gets a folder of its own.
      expect(attachments[0]?.localPath).toMatch(
        new RegExp(`${join("channel-attachments", "telegram_user", "100555~[0-9a-f]{12}", "7")}`),
      );
      await expect(readFile(attachments[0]!.localPath!)).resolves.toEqual(body);
    });

    it("keeps the files of the same message id and chat apart on two accounts", async () => {
      const save = async (channel: string, body: string) => {
        internals.client = { downloadMedia: rs.fn().mockResolvedValue(Buffer.from(body)) };
        const [saved] = await adapter.saveIncomingAttachments({
          ...inbound(documentMessage()),
          channel,
        });
        return saved?.localPath ?? "";
      };

      const first = await save("channel-of-the-first", "first");
      const second = await save("channel-of-the-second", "second");

      await expect(readFile(first, "utf8")).resolves.toBe("first");
      await expect(readFile(second, "utf8")).resolves.toBe("second");
    });

    it("keeps the attachments as they are when raw is missing or not an Api.Message", async () => {
      const downloadMedia = rs.fn();
      internals.client = { downloadMedia };

      const missing = inbound();
      await expect(adapter.saveIncomingAttachments(missing)).resolves.toBe(missing.attachments);
      const foreign = inbound({ id: 7, media: {} });
      await expect(adapter.saveIncomingAttachments(foreign)).resolves.toBe(foreign.attachments);
      expect(downloadMedia).not.toHaveBeenCalled();
    });
  });
});

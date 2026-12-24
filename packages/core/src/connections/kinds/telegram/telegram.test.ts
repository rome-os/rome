import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { chatAttachmentDirectory } from "../../inbound/attachment-files.js";
import { channelMessageOf } from "../../../chats/connected-accounts/channel-message.js";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { describe, it, expect, beforeEach, afterEach, rs } from "@rstest/core";
import { InputFile } from "grammy";
import { settled } from "../../actor/messaging-client.js";
import { ran } from "../../test-fixtures.js";
import { TelegramAdapter, telegramMentions } from "./telegram.js";
import { FakeTelegramApi } from "../../../test/kit/fake-telegram.js";
import type { ChannelMessage, ChatId } from "@rome-os/app-runtime";
import type { OutgoingMessage } from "../../../types.js";

// The Telegram Bot API server is the process edge here, played by
// FakeTelegramApi through the adapter's createBot seam: grammy itself runs
// for real (filter middleware, init, long-poll lifecycle, InputFile), and the
// fake answers outbound API calls at the wire layer. Assertions read raw
// { method, payload } pairs — the actual outbound HTTP contract. Profile
// paths resolve through HOME/ROME_PROFILE env scoping (no module mocks), and
// the file-download fetch is a stubbed global until the kit grows
// fetchRecorder (PR 7 on #763).

describe("TelegramAdapter", () => {
  let adapter: TelegramAdapter;
  let telegram: FakeTelegramApi;
  /** Stops what `run` started. */
  let stop: (() => Promise<void>) | undefined;
  let sandboxHome: string;

  beforeEach(async () => {
    rs.unstubAllGlobals();
    sandboxHome = await mkdtemp(join(tmpdir(), "rome-telegram-"));
    rs.stubEnv("HOME", sandboxHome);
    rs.stubEnv("ROME_PROFILE", "telegram-test");
    telegram = new FakeTelegramApi();
    adapter = new TelegramAdapter({ botToken: "test-token" }, telegram.createBot);
  });

  afterEach(async () => {
    await stop?.();
    stop = undefined;
    rs.unstubAllEnvs();
    await rm(sandboxHome, { recursive: true, force: true });
  });

  const CHAT = "chat-99" as ChatId;

  const sent = (chatId: ChatId, message: OutgoingMessage) => settled(adapter.send(chatId, message));

  /** A Telegram `message` update, in real Bot API wire shape. */
  function makeUpdate(overrides: Record<string, unknown> = {}) {
    return {
      message: {
        message_id: 42,
        date: 1700000000,
        text: "hello",
        from: {
          id: 111,
          is_bot: false,
          first_name: "Alice",
          last_name: "Smith",
          ...((overrides.from as Record<string, unknown>) ?? {}),
        },
        chat: {
          id: 999,
          type: "private",
          ...((overrides.chat as Record<string, unknown>) ?? {}),
        },
        ...((overrides.message as Record<string, unknown>) ?? {}),
      },
    };
  }

  /** Start the adapter, wait for polling, and collect inbound messages. */
  async function startCapturing(): Promise<ChannelMessage[]> {
    const captured: ChannelMessage[] = [];
    stop = ran(adapter, (msg) => captured.push(channelMessageOf(msg, "telegram")));
    await telegram.untilPolling();
    return captured;
  }

  describe("inbound messages", () => {
    it("emits a private message as the channel's record, with the Bot API message as raw", async () => {
      const captured = await startCapturing();
      const update = makeUpdate({ from: { username: "alice_smith" } });

      await telegram.emitUpdate(update);

      expect(captured).toEqual([
        {
          channel: "telegram",
          direction: "inbound",
          messageId: "42",
          chatId: "999",
          senderId: "111",
          senderDisplayName: "Alice Smith",
          senderUsername: "alice_smith",
          text: "hello",
          attachments: [],
          timestamp: new Date(1700000000 * 1000),
          thread: { kind: "dm" },
          addressing: "direct",
          raw: update.message,
        },
      ]);
      expect(captured[0]).not.toHaveProperty("replyTo");
    });

    it("recognizes commands addressed to this bot in groups", async () => {
      const captured = await startCapturing();
      for (const text of ["/start@FAKE_BOT", "/start@other_bot", "/start"]) {
        await telegram.emitUpdate(
          makeUpdate({
            chat: { id: -555, type: "group" },
            message: { text, entities: [{ type: "bot_command", offset: 0, length: text.length }] },
          }),
        );
      }
      expect(captured.map((message) => message.addressing)).toEqual([
        "mention",
        "ambient",
        "ambient",
      ]);
    });

    it("distinguishes ambient groups, bot mentions, replies and anonymous channel senders", async () => {
      const captured = await startCapturing();
      await telegram.emitUpdate(makeUpdate({ chat: { id: -555, type: "group" } }));
      await telegram.emitUpdate(
        makeUpdate({
          chat: { id: -555, type: "group" },
          message: {
            text: "@FAKE_BOT hello",
            entities: [{ type: "mention", offset: 0, length: 9 }],
          },
        }),
      );
      await telegram.emitUpdate(
        makeUpdate({
          chat: { id: -555, type: "group" },
          message: {
            reply_to_message: {
              message_id: 1,
              date: 1700000000,
              chat: { id: -555, type: "group" },
              from: { id: 424242, is_bot: true, first_name: "bot" },
            },
          },
        }),
      );
      await telegram.emitUpdate(
        makeUpdate({
          chat: { id: -555, type: "group" },
          message: {
            sender_chat: { id: -555, type: "group", title: "Anonymous" },
          },
        }),
      );
      expect(captured.map((msg) => msg.addressing)).toEqual([
        "ambient",
        "mention",
        "reply",
        "ambient",
      ]);
      expect(captured[3].senderId).toBe("-555");
    });

    it("names a group conversation's thread", async () => {
      const captured = await startCapturing();

      await telegram.emitUpdate(
        makeUpdate({ chat: { id: 555, type: "group", title: "My Group" } }),
      );

      expect(captured[0].thread).toEqual({ kind: "group", name: "My Group" });
      expect(captured[0].chatId).toBe("555");
    });

    it("extracts photo attachments (uses largest)", async () => {
      const captured = await startCapturing();

      await telegram.emitUpdate(
        makeUpdate({
          message: {
            text: undefined,
            caption: "nice pic",
            photo: [
              { file_id: "small", width: 100, height: 100 },
              { file_id: "large", width: 800, height: 600 },
            ],
          },
        }),
      );

      expect(captured[0].attachments).toEqual([
        { type: "image", url: "large", caption: "nice pic" },
      ]);
    });

    it("extracts document attachments", async () => {
      const captured = await startCapturing();

      await telegram.emitUpdate(
        makeUpdate({
          message: {
            text: undefined,
            caption: "my doc",
            document: {
              file_id: "doc-123",
              mime_type: "application/pdf",
              file_name: "report.pdf",
            },
          },
        }),
      );

      expect(captured[0].attachments).toEqual([
        {
          type: "document",
          url: "doc-123",
          mimeType: "application/pdf",
          fileName: "report.pdf",
          caption: "my doc",
        },
      ]);
    });

    it("uses caption as text when no text present", async () => {
      const captured = await startCapturing();

      await telegram.emitUpdate(
        makeUpdate({
          message: {
            text: undefined,
            caption: "caption text",
            photo: [{ file_id: "img", width: 100, height: 100 }],
          },
        }),
      );

      expect(captured[0].text).toBe("caption text");
    });

    it("extracts the reply reference", async () => {
      const captured = await startCapturing();

      await telegram.emitUpdate(
        makeUpdate({
          message: {
            message_id: 10,
            text: "replying",
            reply_to_message: {
              message_id: 5,
              date: 1700000000,
              chat: { id: 999, type: "private" },
            },
          },
        }),
      );

      expect(captured[0].replyTo).toEqual({ messageId: "5" });
    });

    it("emits a channel post as the channel speaking", async () => {
      const captured = await startCapturing();

      // A channel post is a channel identity even when an author is supplied.
      await telegram.emitUpdate({
        channel_post: {
          message_id: 77,
          from: { id: 111, is_bot: false, first_name: "Alice" },
          date: 1700000000,
          text: "channel announcement",
          chat: { id: -1001234, type: "channel", title: "My Channel" },
        },
      });

      expect(captured).toHaveLength(1);
      expect(captured[0].messageId).toBe("77");
      expect(captured[0].channel).toBe("telegram");
      expect(captured[0].senderId).toBe("-1001234");
      expect(captured[0].senderDisplayName).toBe("My Channel");
      expect(captured[0]).not.toHaveProperty("senderUsername");
      expect(captured[0].chatId).toBe("-1001234");
      expect(captured[0].thread).toEqual({ kind: "group", name: "My Channel" });
      expect(captured[0].text).toBe("channel announcement");
    });

    it("ignores update types the adapter did not subscribe to", async () => {
      const captured = await startCapturing();

      // grammy's real filter middleware drops e.g. edited_message updates
      await telegram.emitUpdate({
        edited_message: {
          message_id: 43,
          date: 1700000001,
          text: "edited!",
          from: { id: 111, is_bot: false, first_name: "Alice" },
          chat: { id: 999, type: "private" },
        },
      });

      expect(captured).toEqual([]);
    });
  });

  describe("send()", () => {
    it("sends a text message with HTML parse mode", async () => {
      const outgoing: OutgoingMessage = { text: "hi there" };
      const receipt = await sent(CHAT, outgoing);

      expect(receipt).toEqual({ chatId: CHAT, messageId: expect.any(String) });
      expect(telegram.sent).toEqual([
        {
          method: "sendMessage",
          payload: { chat_id: "chat-99", text: "hi there", parse_mode: "HTML" },
        },
      ]);
    });

    it("converts markdown bold/italic to HTML", async () => {
      const outgoing: OutgoingMessage = { text: "**bold** and *italic*" };
      await sent(CHAT, outgoing);

      expect(telegram.sent).toEqual([
        {
          method: "sendMessage",
          payload: {
            chat_id: "chat-99",
            text: "<b>bold</b> and <i>italic</i>",
            parse_mode: "HTML",
          },
        },
      ]);
    });

    it("converts code blocks to <pre>", async () => {
      const outgoing: OutgoingMessage = { text: "```js\nconsole.log(1)\n```" };
      await sent(CHAT, outgoing);

      expect(telegram.sent).toHaveLength(1);
      const text = telegram.sent[0].payload.text as string;
      expect(telegram.sent[0].method).toBe("sendMessage");
      expect(text).toContain("<pre>");
      expect(text).toContain("console.log(1)");
    });

    it("converts headers to bold text", async () => {
      const outgoing: OutgoingMessage = { text: "## My Header\nsome text" };
      await sent(CHAT, outgoing);

      expect(telegram.sent).toHaveLength(1);
      const text = telegram.sent[0].payload.text as string;
      expect(telegram.sent[0].method).toBe("sendMessage");
      expect(text).toContain("<b>My Header</b>");
      expect(text).not.toContain("##");
    });

    it("sends a long text as several messages of at most 4096 characters, the first quoting", async () => {
      const paragraph = (n: number) => `Paragraph ${n}: ${"word ".repeat(150).trim()}`;
      const fence = `\`\`\`\n${"const x = 1;\n".repeat(40)}\`\`\``;
      const text = [
        paragraph(1),
        paragraph(2),
        paragraph(3),
        paragraph(4),
        fence,
        paragraph(5),
      ].join("\n\n");
      const receipt = await sent(CHAT, { text, replyToMessageId: "41" });

      expect(telegram.sent.length).toBeGreaterThan(1);
      for (const sent of telegram.sent) {
        expect(sent.method).toBe("sendMessage");
        expect((sent.payload.text as string).length).toBeLessThanOrEqual(4096);
      }
      expect(telegram.sent.map((sent) => sent.payload.reply_parameters)).toEqual([
        { message_id: 41 },
        ...telegram.sent.slice(1).map(() => undefined),
      ]);
      // The code block reaches one message whole.
      const withCode = telegram.sent.filter((sent) =>
        (sent.payload.text as string).includes("const x = 1;"),
      );
      expect(withCode).toHaveLength(1);
      expect((withCode[0]!.payload.text as string).match(/const x = 1;/g)).toHaveLength(40);
      expect(receipt.messageId).toBeDefined();
    });

    it("writes a table as a list, since Telegram draws none", async () => {
      await sent(CHAT, { text: "| Day | Plan |\n| --- | --- |\n| 1 | West Lake |" });
      expect(telegram.sent[0]!.payload.text).toBe("- Day: 1 · Plan: West Lake");
    });

    it("falls back to plain text when HTML parsing fails", async () => {
      telegram.failNextSend("Bad Request: can't parse entities");

      const outgoing: OutgoingMessage = { text: "broken <markup" };
      await sent(CHAT, outgoing);

      // Telegram rejected the HTML attempt, then accepted the plain-text retry
      expect(telegram.sent).toHaveLength(2);
      expect(telegram.sent[0].method).toBe("sendMessage");
      expect(telegram.sent[0].payload.parse_mode).toBe("HTML");
      expect(telegram.sent[1]).toEqual({
        method: "sendMessage",
        payload: { chat_id: "chat-99", text: "broken <markup" },
      });
    });

    it("sends attachments via appropriate API methods", async () => {
      const file = join(sandboxHome, "file.pdf");
      await writeFile(file, "%PDF-1.4");
      const outgoing: OutgoingMessage = {
        attachments: [
          { type: "image", source: "https://example.com/pic.png", caption: "pic" },
          { type: "document", source: file },
        ],
      };
      await sent(CHAT, outgoing);

      expect(telegram.sent).toHaveLength(2);
      expect(telegram.sent[0]).toEqual({
        method: "sendPhoto",
        payload: { chat_id: "chat-99", photo: "https://example.com/pic.png", caption: "pic" },
      });
      // Local files are wrapped in grammy's InputFile for multipart upload
      expect(telegram.sent[1].method).toBe("sendDocument");
      expect(telegram.sent[1].payload.chat_id).toBe("chat-99");
      const document = telegram.sent[1].payload.document;
      expect(document).toBeInstanceOf(InputFile);
      expect((document as InputFile).filename).toBe("file.pdf");
    });
  });

  describe("send() with blank text", () => {
    it("sends an attachment beside blank text parts alone, quoting on the attachment", async () => {
      await sent(CHAT, {
        parts: [{ type: "text", content: "  " }],
        attachments: [{ type: "image", source: "https://example.com/pic.png" }],
        replyToMessageId: "41",
      });

      expect(telegram.sent).toHaveLength(1);
      expect(telegram.sent[0]?.method).toBe("sendPhoto");
      expect(telegram.sent[0]?.payload).toMatchObject({
        chat_id: "chat-99",
        photo: "https://example.com/pic.png",
        reply_parameters: { message_id: 41 },
      });
    });
  });

  describe("saveIncomingAttachments()", () => {
    it("downloads Telegram bot attachments through the size-limited reader", async () => {
      const body = Buffer.from("image-data");
      telegram.addFile("file-id", "photos/photo.jpg");
      rs.stubGlobal(
        "fetch",
        rs.fn(async () => {
          return new Response(body, {
            status: 200,
            headers: { "content-type": "image/jpeg" },
          });
        }),
      );

      const attachments = await adapter.saveIncomingAttachments({
        channel: "telegram",
        direction: "inbound",
        messageId: "42",
        chatId: "999" as ChatId,
        senderId: "111",
        timestamp: new Date("2026-05-10T00:00:00Z"),
        text: "",
        attachments: [{ type: "image", url: "file-id" }],
      });

      expect(fetch).toHaveBeenCalledWith(
        "https://api.telegram.org/file/bottest-token/photos/photo.jpg",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(attachments[0].localPath).toBeTruthy();
      // Persisted inside the env-scoped profile sandbox, not the real HOME
      expect(attachments[0].localPath).toContain(sandboxHome);
      // Saved under the channel, the chat's own folder and the message.
      expect(attachments[0].localPath).toContain(
        join(
          "channel-attachments",
          "telegram",
          basename(chatAttachmentDirectory("telegram", "999")),
          "42",
        ),
      );
      expect(attachments[0].mimeType).toBe("image/jpeg");
      await expect(readFile(attachments[0].localPath!)).resolves.toEqual(body);
    });

    it("keeps the files of the same message id and chat apart on two bots", async () => {
      telegram.addFile("file-id", "photos/photo.jpg");
      const save = async (channel: string, body: string) => {
        rs.stubGlobal(
          "fetch",
          rs.fn(async () => new Response(body, { headers: { "content-type": "image/jpeg" } })),
        );
        const [saved] = await adapter.saveIncomingAttachments({
          channel,
          direction: "inbound",
          messageId: "42",
          chatId: "999" as ChatId,
          senderId: "111",
          timestamp: new Date("2026-05-10T00:00:00Z"),
          text: "",
          attachments: [{ type: "image", url: "file-id" }],
        });
        return saved?.localPath ?? "";
      };

      const first = await save("bot-one", "first");
      const second = await save("bot-two", "second");

      await expect(readFile(first, "utf8")).resolves.toBe("first");
      await expect(readFile(second, "utf8")).resolves.toBe("second");
    });
  });

  describe("lifecycle", () => {
    it("polls while it runs, and no longer once it is stopped", async () => {
      stop = ran(adapter, () => {});
      await telegram.untilPolling();
      expect(telegram.tokens).toEqual(["test-token"]);
      expect(telegram.polling).toBe(true);

      await stop();
      expect(telegram.polling).toBe(false);
      // A stopped transport no longer delivers, matching the real polling loop
      await expect(telegram.emitUpdate(makeUpdate())).rejects.toThrow(/not polling/);
    });

    it("fails loudly on Bot API methods the fake does not model", async () => {
      // Guards against silent drift: a future adapter API call must be taught
      // to the fake before its tests can pass.
      const bot = new FakeTelegramApi().createBot("drift-token");
      await expect(bot.api.raw.banChatMember({ chat_id: 1, user_id: 2 })).rejects.toThrow(
        /unmodeled Bot API method "banChatMember"/,
      );
    });
  });
});

describe("telegramMentions", () => {
  const me = { id: 42, username: "RomeBot" };

  it("names the bot by its id, a text mention by its user, and another handle by the handle", () => {
    const text = "@romebot ask @bob and Ann /stop@RomeBot";
    expect(
      telegramMentions(
        [
          { type: "mention", offset: 0, length: 8 },
          { type: "mention", offset: 13, length: 4 },
          {
            type: "text_mention",
            offset: 22,
            length: 3,
            user: { id: 7, is_bot: false, first_name: "Ann" },
          },
          { type: "bot_command", offset: 26, length: 13 },
        ],
        text,
        me,
      ),
    ).toEqual(["42", "@bob", "7"]);
  });

  it("lists nobody when no entity mentions anyone", () => {
    expect(telegramMentions([{ type: "bold", offset: 0, length: 2 }], "hi", me)).toEqual([]);
  });
});

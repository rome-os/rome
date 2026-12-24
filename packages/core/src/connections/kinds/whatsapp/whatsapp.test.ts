import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { chatAttachmentDirectory } from "../../inbound/attachment-files.js";
import { channelMessageOf } from "../../../chats/connected-accounts/channel-message.js";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { describe, it, expect, beforeEach, afterEach, rs } from "@rstest/core";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { createWhatsAppAuthState } from "./auth-state.js";
import { whatsappRuntime } from "./run.js";
import { fakeWhatsApp, noSync } from "./test-fakes.js";
import { WhatsAppAdapter, type WhatsAppLinkEvents } from "./whatsapp.js";
import * as firstUseModule from "../../../lib/require-on-first-use.js" with {
  rstest: "importActual",
};
import type { ChannelMessage, ChatId, OutgoingMessage } from "@rome-os/app-runtime";
import type {
  WhatsAppSyncSink,
  WaContactInput,
  WaChatInput,
  WaMessageInput,
} from "./whatsapp-sync.js";

const mockDownloadMediaMessage = rs.hoisted(() => rs.fn());
const profileMemoryDir = rs.hoisted(() => ({ value: "" }));

rs.mock("../../../paths.js", () => ({
  getProfileMemoryDir: () => profileMemoryDir.value,
}));

// Faithful re-implementations of Baileys' JID helpers (the real module pulls in
// libsignal + native deps, so we don't importActual it). These mirror
// WABinary/jid-utils: strip the `:device`/`_agent` suffix, keep the server, and
// compare users by number only.
function decodeUser(jid?: string): string | undefined {
  return jid?.split("@")[0]?.split(":")[0]?.split("_")[0];
}

// The adapter loads Baileys through the first-use loader, so the stub stands in
// for Baileys there and every other package loads for real.
rs.mock("../../../lib/require-on-first-use.js", () => {
  const baileys = {
    initAuthCreds: () => ({}),
    BufferJSON: {},
    DisconnectReason: { loggedOut: 401 },
    downloadMediaMessage: mockDownloadMediaMessage,
    jidNormalizedUser: (jid?: string) => {
      if (!jid) return "";
      const server = jid.slice(jid.indexOf("@") + 1);
      return `${decodeUser(jid)}@${server === "c.us" ? "s.whatsapp.net" : server}`;
    },
    areJidsSameUser: (a?: string, b?: string) => decodeUser(a) === decodeUser(b),
    isJidGroup: (jid?: string) => jid?.endsWith("@g.us"),
  };
  return {
    requireOnFirstUse: (specifier: string) =>
      specifier === "@whiskeysockets/baileys"
        ? () => baileys
        : firstUseModule.requireOnFirstUse(specifier),
  };
});

// Helpers

function makeWAMessage(overrides: Record<string, unknown> = {}) {
  return {
    key: {
      remoteJid: "1234567890@s.whatsapp.net",
      id: "wa-msg-001",
      fromMe: false,
      participant: undefined,
      ...((overrides.key as Record<string, unknown>) ?? {}),
    },
    pushName: "Bob",
    messageTimestamp: 1700000000,
    message: {
      conversation: "hello from whatsapp",
      ...((overrides.message as Record<string, unknown>) ?? {}),
    },
    ...Object.fromEntries(
      Object.entries(overrides).filter(([k]) => !["key", "message"].includes(k)),
    ),
  };
}

// Tests

describe("WhatsAppAdapter", () => {
  const SELF = { id: "1234567890@s.whatsapp.net" };
  let whatsapp: ReturnType<typeof fakeWhatsApp>;
  let adapter: WhatsAppAdapter;
  let links: Array<Fiber.Fiber<never, unknown>>;

  beforeEach(async () => {
    rs.clearAllMocks();
    profileMemoryDir.value = await mkdtemp(join(tmpdir(), "rome-whatsapp-"));
    links = [];
    connectAs(SELF);
  });

  afterEach(async () => {
    await whatsappRuntime.runPromise(Fiber.interruptAll(links));
    await rm(profileMemoryDir.value, { recursive: true, force: true });
  });

  /** An adapter whose sockets are signed in as `user`, syncing to `syncSink`. */
  function connectAs(user: typeof SELF & { lid?: string; name?: string }, syncSink = noSync) {
    whatsapp = fakeWhatsApp(user);
    adapter = new WhatsAppAdapter({ syncSinkOf: () => syncSink, openSocket: whatsapp.openSocket });
  }

  /** Links the adapter and answers its socket. */
  function link(events?: WhatsAppLinkEvents) {
    const auth = createWhatsAppAuthState(null, () => Effect.void);
    links.push(whatsappRuntime.runFork(adapter.run(auth, events)));
    const [socket] = whatsapp.sockets;
    if (!socket) throw new Error("no socket was opened");
    return socket;
  }

  describe("inbound messages", () => {
    it("emits a private message as the channel's record, with the WAMessage as raw", async () => {
      let captured: ChannelMessage | undefined;
      adapter.onInbound(async (msg) => {
        captured = channelMessageOf(msg, "whatsapp");
      });
      const socket = link();
      const waMsg = makeWAMessage();

      // Trigger the messages.upsert event
      socket.emit("messages.upsert", {
        messages: [waMsg],
      });

      expect(captured).toStrictEqual({
        channel: "whatsapp",
        direction: "inbound",
        messageId: "wa-msg-001",
        chatId: "1234567890@s.whatsapp.net",
        senderId: "1234567890@s.whatsapp.net",
        senderDisplayName: "Bob",
        text: "hello from whatsapp",
        attachments: [],
        timestamp: new Date(1700000000 * 1000),
        thread: { kind: "dm" },
        raw: waMsg,
      });
    });

    it("emits a group message with the participant as sender", async () => {
      let captured: ChannelMessage | undefined;
      adapter.onInbound(async (msg) => {
        captured = channelMessageOf(msg, "whatsapp");
      });
      const socket = link();

      socket.emit("messages.upsert", {
        messages: [
          makeWAMessage({
            key: {
              remoteJid: "group123@g.us",
              id: "wa-msg-002",
              fromMe: false,
              participant: "sender@s.whatsapp.net",
            },
          }),
        ],
      });

      expect(captured!.thread).toEqual({ kind: "group" });
      expect(captured!.chatId).toBe("group123@g.us");
      expect(captured!.senderId).toBe("sender@s.whatsapp.net");
    });

    it("extracts image attachments", async () => {
      let captured: ChannelMessage | undefined;
      adapter.onInbound(async (msg) => {
        captured = channelMessageOf(msg, "whatsapp");
      });
      const socket = link();

      socket.emit("messages.upsert", {
        messages: [
          makeWAMessage({
            message: {
              imageMessage: {
                mimetype: "image/jpeg",
                caption: "photo caption",
              },
            },
          }),
        ],
      });

      expect(captured!.attachments).toHaveLength(1);
      expect(captured!.attachments[0]).toEqual({
        type: "image",
        mimeType: "image/jpeg",
        caption: "photo caption",
      });
    });

    it("extracts document attachments", async () => {
      let captured: ChannelMessage | undefined;
      adapter.onInbound(async (msg) => {
        captured = channelMessageOf(msg, "whatsapp");
      });
      const socket = link();

      socket.emit("messages.upsert", {
        messages: [
          makeWAMessage({
            message: {
              documentMessage: {
                mimetype: "application/pdf",
                fileName: "report.pdf",
                caption: "the report",
              },
            },
          }),
        ],
      });

      expect(captured!.attachments).toHaveLength(1);
      expect(captured!.attachments[0]).toEqual({
        type: "document",
        mimeType: "application/pdf",
        fileName: "report.pdf",
        caption: "the report",
      });
    });

    it("uses remoteJid as senderId for private chats", async () => {
      let captured: ChannelMessage | undefined;
      adapter.onInbound(async (msg) => {
        captured = channelMessageOf(msg, "whatsapp");
      });
      const socket = link();

      socket.emit("messages.upsert", {
        messages: [
          makeWAMessage({
            key: {
              remoteJid: "5551234@s.whatsapp.net",
              id: "wa-msg-003",
              fromMe: false,
            },
          }),
        ],
      });

      // Private: senderId === remoteJid
      expect(captured!.senderId).toBe("5551234@s.whatsapp.net");
    });

    it("leaves the sender's name out when WhatsApp sends none", async () => {
      let captured: ChannelMessage | undefined;
      adapter.onInbound(async (msg) => {
        captured = channelMessageOf(msg, "whatsapp");
      });
      const socket = link();

      socket.emit("messages.upsert", {
        messages: [{ ...makeWAMessage(), pushName: undefined }],
      });

      expect(captured).not.toHaveProperty("senderDisplayName");
    });
  });

  describe("address-book sync", () => {
    function makeSink() {
      const calls = {
        contacts: [] as WaContactInput[],
        chats: [] as WaChatInput[],
        messages: [] as WaMessageInput[],
      };
      const sink: WhatsAppSyncSink = {
        async upsertContacts(c) {
          calls.contacts.push(...c);
        },
        async upsertChats(c) {
          calls.chats.push(...c);
        },
        async upsertMessages(m) {
          calls.messages.push(...m);
        },
      };
      return { sink, calls };
    }

    it("persists contacts, chats, and messages from the initial history sync", async () => {
      const { sink, calls } = makeSink();
      connectAs(SELF, sink);
      const socket = link();

      socket.emit("messaging-history.set", {
        contacts: [{ id: "111@s.whatsapp.net", name: "Alice", notify: "Ali", phoneNumber: "111" }],
        chats: [{ id: "111@s.whatsapp.net", name: "Alice", conversationTimestamp: 1700000000 }],
        messages: [
          makeWAMessage({ key: { remoteJid: "111@s.whatsapp.net", id: "h1", fromMe: false } }),
        ],
        progress: 50,
      });

      expect(calls.contacts).toHaveLength(1);
      expect(calls.contacts[0]).toMatchObject({
        jid: "111@s.whatsapp.net",
        name: "Alice",
        notify: "Ali",
      });
      expect(calls.chats[0]).toMatchObject({ jid: "111@s.whatsapp.net", isGroup: false });
      expect(calls.messages[0]).toMatchObject({
        id: "h1",
        chatJid: "111@s.whatsapp.net",
        text: "hello from whatsapp",
      });
    });

    it("mirrors our own outbound messages even though the agent pipeline skips them", async () => {
      const { sink, calls } = makeSink();
      let handled = false;
      connectAs(SELF, sink);
      adapter.onInbound(async () => {
        handled = true;
      });
      const socket = link();

      socket.emit("messages.upsert", {
        messages: [
          makeWAMessage({ key: { remoteJid: "111@s.whatsapp.net", id: "own1", fromMe: true } }),
        ],
      });

      expect(handled).toBe(false); // agent pipeline ignores fromMe
      expect(calls.messages).toHaveLength(1);
      expect(calls.messages[0]).toMatchObject({ id: "own1", fromMe: true });
    });

    it("stores a reaction as an emoji pinned to its target, off the agent pipeline", async () => {
      const { sink, calls } = makeSink();
      let handled = false;
      connectAs(SELF, sink);
      adapter.onInbound(async () => {
        handled = true;
      });
      const socket = link();

      socket.emit("messages.upsert", {
        messages: [
          makeWAMessage({
            key: { remoteJid: "111@s.whatsapp.net", id: "r1", fromMe: false },
            message: { reactionMessage: { key: { id: "target-1" }, text: "❤️" } },
          }),
          // An empty emoji is a reaction removal — dropped, never stored.
          makeWAMessage({
            key: { remoteJid: "111@s.whatsapp.net", id: "r2", fromMe: false },
            message: { reactionMessage: { key: { id: "target-1" }, text: "" } },
          }),
        ],
      });

      expect(handled).toBe(false); // a reaction is not an inbound turn
      expect(calls.messages).toHaveLength(1); // removal dropped
      expect(calls.messages[0]).toMatchObject({
        id: "r1",
        type: "reaction",
        text: "❤️",
        reactsToId: "target-1",
      });
    });

    it("drops contentless protocol frames instead of mirroring empty bubbles", async () => {
      const { sink, calls } = makeSink();
      const handledIds: string[] = [];
      connectAs(SELF, sink);
      adapter.onInbound(async (m) => {
        handledIds.push(channelMessageOf(m, "whatsapp").messageId);
      });
      const socket = link();

      socket.emit("messages.upsert", {
        messages: [
          // A real text turn is mirrored and handled as usual.
          makeWAMessage({
            key: { remoteJid: "111@s.whatsapp.net", id: "real1", fromMe: false },
          }),
          // Sender-key distribution / app-state frames arrive in a burst at
          // connect time with no renderable content — neither stored nor handled.
          makeWAMessage({
            key: { remoteJid: "111@s.whatsapp.net", id: "proto1", fromMe: false },
            message: { conversation: undefined, senderKeyDistributionMessage: { groupId: "g" } },
          }),
          makeWAMessage({
            key: { remoteJid: "111@s.whatsapp.net", id: "proto2", fromMe: false },
            message: { conversation: undefined, protocolMessage: { type: 3 } },
          }),
        ],
      });

      expect(handledIds).toEqual(["real1"]); // protocol frames never reach the agent
      expect(calls.messages).toHaveLength(1);
      expect(calls.messages[0]).toMatchObject({ id: "real1", type: "text" });
    });

    it("keeps visible WhatsApp payloads that do not have first-class renderers yet", async () => {
      const { sink, calls } = makeSink();
      const handled: ChannelMessage[] = [];
      connectAs(SELF, sink);
      adapter.onInbound(async (m) => {
        handled.push(channelMessageOf(m, "whatsapp"));
      });
      const socket = link();

      socket.emit("messages.upsert", {
        messages: [
          makeWAMessage({
            key: { remoteJid: "111@s.whatsapp.net", id: "loc1", fromMe: false },
            message: {
              conversation: undefined,
              locationMessage: { name: "Cafe Roma", address: "12 Main St" },
            },
          }),
          makeWAMessage({
            key: { remoteJid: "111@s.whatsapp.net", id: "contact1", fromMe: false },
            message: {
              conversation: undefined,
              contactMessage: { displayName: "Alice Example" },
            },
          }),
          makeWAMessage({
            key: { remoteJid: "111@s.whatsapp.net", id: "poll1", fromMe: false },
            message: {
              conversation: undefined,
              pollCreationMessage: { name: "Lunch?", options: [{ optionName: "Pizza" }] },
            },
          }),
          makeWAMessage({
            key: { remoteJid: "111@s.whatsapp.net", id: "unknown1", fromMe: false },
            message: {
              conversation: undefined,
              placeholderMessage: { type: 1 },
            },
          }),
        ],
      });

      expect(handled.map((m) => [m.messageId, m.text])).toEqual([
        ["loc1", "Location: Cafe Roma"],
        ["contact1", "Contact: Alice Example"],
        ["poll1", "Poll: Lunch?"],
        ["unknown1", "Unsupported WhatsApp placeholder message"],
      ]);
      expect(calls.messages.map((m) => [m.id, m.type, m.text])).toEqual([
        ["loc1", "location", "Location: Cafe Roma"],
        ["contact1", "contact", "Contact: Alice Example"],
        ["poll1", "poll", "Poll: Lunch?"],
        ["unknown1", "unsupported", "Unsupported WhatsApp placeholder message"],
      ]);
    });

    it("unwraps view-once and ephemeral containers before summarizing content", async () => {
      const { sink, calls } = makeSink();
      let handled: ChannelMessage | undefined;
      connectAs(SELF, sink);
      adapter.onInbound(async (m) => {
        handled = channelMessageOf(m, "whatsapp");
      });
      const socket = link();

      socket.emit("messages.upsert", {
        messages: [
          makeWAMessage({
            key: { remoteJid: "111@s.whatsapp.net", id: "wrapped1", fromMe: false },
            message: {
              conversation: undefined,
              viewOnceMessage: {
                message: {
                  imageMessage: {
                    mimetype: "image/jpeg",
                    caption: "secret-ish photo",
                  },
                },
              },
            },
          }),
        ],
      });

      expect(handled?.text).toBe("secret-ish photo");
      expect(handled?.attachments).toEqual([
        { type: "image", mimeType: "image/jpeg", caption: "secret-ish photo" },
      ]);
      expect(calls.messages[0]).toMatchObject({
        id: "wrapped1",
        type: "image",
        text: "secret-ish photo",
        hasMedia: true,
      });
    });

    it("upserts contacts from contacts.upsert", async () => {
      const { sink, calls } = makeSink();
      connectAs(SELF, sink);
      const socket = link();

      socket.emit("contacts.upsert", [
        { id: "222@s.whatsapp.net", name: "Bob" },
        { id: "lid-contact@lid", phoneNumber: "15551234567@s.whatsapp.net" },
      ]);

      expect(calls.contacts[0]).toMatchObject({ jid: "222@s.whatsapp.net", name: "Bob" });
      expect(calls.contacts[0].phoneNumber).toBe("222");
      expect(calls.contacts[1]).toMatchObject({
        jid: "lid-contact@lid",
        phoneNumber: "15551234567",
      });
    });
  });

  describe("connection handling", () => {
    it("hands each linking QR to the onQr sink", async () => {
      const qrs: string[] = [];
      const socket = link({ onQr: (qr) => qrs.push(qr) });

      socket.emit("connection.update", { qr: "qr-1" });
      socket.emit("connection.update", { connection: "connecting" });
      socket.emit("connection.update", { qr: "qr-2" });

      expect(qrs).toEqual(["qr-1", "qr-2"]);
    });

    const close = (statusCode: number) => ({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode }, message: "connection lost" } },
    });

    /** Runs `test` beside a link, on a clock only `TestClock.adjust` moves. */
    function whileLinked(test: (linked: Fiber.Fiber<never, unknown>) => Effect.Effect<void>) {
      const auth = createWhatsAppAuthState(null, () => Effect.void);
      return whatsappRuntime.runPromise(
        Effect.gen(function* () {
          const linked = yield* Effect.forkScoped(adapter.run(auth), { startImmediately: true });
          yield* test(linked);
        }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
      );
    }

    it("opens a new socket a second after one drops, waiting longer each time", () =>
      whileLinked(() =>
        Effect.gen(function* () {
          const { sockets } = whatsapp;
          sockets[0]!.emit("connection.update", close(500));
          yield* TestClock.adjust(999);
          expect(sockets).toHaveLength(1);
          yield* TestClock.adjust(1);
          expect(sockets).toHaveLength(2);
          expect(sockets.map((socket) => socket.ended)).toEqual([true, false]);

          sockets[1]!.emit("connection.update", close(500));
          yield* TestClock.adjust(1_999);
          expect(sockets).toHaveLength(2);
          yield* TestClock.adjust(1);
          expect(sockets).toHaveLength(3);

          // A socket that opened starts the waits over.
          sockets[2]!.emit("connection.update", { connection: "open" });
          sockets[2]!.emit("connection.update", close(500));
          yield* TestClock.adjust(1_000);
          expect(sockets).toHaveLength(4);
        }),
      ));

    it("still hears a dropped socket until the next one opens", () => {
      const heard: string[] = [];
      adapter.onInbound((msg) => heard.push(msg.id));
      return whileLinked(() =>
        Effect.gen(function* () {
          const [dropped] = whatsapp.sockets;
          dropped!.emit("connection.update", close(500));
          yield* TestClock.adjust(500);
          dropped!.emit("messages.upsert", { messages: [makeWAMessage()] });
          yield* TestClock.adjust(500);
          dropped!.emit("messages.upsert", { messages: [makeWAMessage({ key: { id: "late" } })] });
          expect(heard).toEqual(["wa-msg-001"]);
        }),
      );
    });

    it("keeps hearing after a message or an event it cannot read", () => {
      const heard: string[] = [];
      adapter.onInbound((msg) => heard.push(msg.id));
      const socket = link();
      const nowhere = makeWAMessage({ key: { remoteJid: undefined, id: "nowhere" } });
      socket.emit("messages.upsert", { messages: [nowhere, makeWAMessage()] });
      socket.emit("contacts.upsert", [null]);
      socket.emit("messages.upsert", { messages: [makeWAMessage({ key: { id: "next" } })] });
      expect(heard).toEqual(["wa-msg-001", "next"]);
      expect(socket.ended).toBe(false);
    });

    it("ends as logged out once WhatsApp unlinks the device", () =>
      whileLinked((linked) =>
        Effect.gen(function* () {
          whatsapp.sockets[0]!.emit("connection.update", close(401));
          const error = yield* Effect.flip(Fiber.join(linked));
          expect(error).toMatchObject({ _tag: "WhatsAppLoggedOut" });
          expect(whatsapp.sockets[0]!.ended).toBe(true);
          yield* TestClock.adjust("1 hour");
          expect(whatsapp.sockets).toHaveLength(1);
        }),
      ));

    it("opens no socket after it is stopped while waiting to reconnect", () =>
      whileLinked((linked) =>
        Effect.gen(function* () {
          whatsapp.sockets[0]!.emit("connection.update", close(500));
          yield* TestClock.adjust(500);
          yield* Fiber.interrupt(linked);
          expect(whatsapp.sockets[0]!.ended).toBe(true);
          yield* TestClock.adjust("1 hour");
          expect(whatsapp.sockets).toHaveLength(1);
        }),
      ));
  });

  describe("own message filtering", () => {
    it("skips messages with fromMe=true", async () => {
      let captured: ChannelMessage | undefined;
      adapter.onInbound(async (msg) => {
        captured = channelMessageOf(msg, "whatsapp");
      });
      const socket = link();

      socket.emit("messages.upsert", {
        messages: [
          makeWAMessage({
            key: {
              remoteJid: "1234567890@s.whatsapp.net",
              id: "wa-msg-own",
              fromMe: true,
            },
          }),
        ],
      });

      expect(captured).toBeUndefined();
    });
  });

  describe("onLinked", () => {
    it("names the authenticated JID once the connection opens", () => {
      const onLinked = rs.fn();
      link({ onLinked }).emit("connection.update", { connection: "open" });
      expect(onLinked).toHaveBeenCalledWith("1234567890@s.whatsapp.net");
    });

    it("strips the device suffix so the guardian maps onto the canonical self JID", () => {
      connectAs({ id: "1234567890:8@s.whatsapp.net" });
      const onLinked = rs.fn();
      link({ onLinked }).emit("connection.update", { connection: "open" });
      expect(onLinked).toHaveBeenCalledWith("1234567890@s.whatsapp.net");
    });
  });

  const send = (chatId: ChatId, message: OutgoingMessage) =>
    whatsappRuntime.runPromise(adapter.send(chatId, message));

  describe("send()", () => {
    const CHAT = "jid@s.whatsapp.net" as ChatId;

    it("sends a text message via the socket and returns its receipt", async () => {
      const socket = link();
      const receipt = await send(CHAT, { text: "hi from bot" });

      expect(socket.sent).toEqual([{ jid: CHAT, content: { text: "hi from bot" } }]);
      expect(receipt).toStrictEqual({ chatId: CHAT, messageId: "sent-1" });
    });

    it("leaves messageId out of the receipt when the socket returns none", async () => {
      Object.assign(link(), { sendMessage: async () => undefined });
      expect(await send(CHAT, { text: "hi" })).toStrictEqual({ chatId: CHAT });
    });

    it("sends each attachment after the text, as its own kind of media", async () => {
      const socket = link();
      const source = join(profileMemoryDir.value, "report.pdf");
      await writeFile(source, "pdf");
      await send(CHAT, {
        text: "see these",
        attachments: [
          { type: "image", source, caption: "a picture" },
          { type: "audio", source },
          { type: "document", source },
        ],
      });

      const file = Buffer.from("pdf");
      expect(socket.sent.map(({ content }) => content)).toEqual([
        { text: "see these" },
        { image: file, caption: "a picture" },
        { audio: file, mimetype: "audio/mpeg" },
        { document: file, mimetype: "application/octet-stream", fileName: "report.pdf" },
      ]);
    });

    it("says why WhatsApp did not take a message", async () => {
      const cause = new Error("Connection Closed");
      Object.assign(link(), {
        sendMessage: async () => {
          throw cause;
        },
      });
      await expect(send(CHAT, { text: "hi" })).rejects.toMatchObject({
        _tag: "WhatsAppSendFailed",
        message: "Connection Closed",
        cause,
      });
    });

    it("throws if socket is not connected", async () => {
      await expect(send(CHAT, { text: "fail" })).rejects.toThrow("WhatsApp not connected");
    });
  });

  describe("JID canonicalization", () => {
    // Self has a device-suffixed phone id and a separate LID address — the two
    // unrelated user numbers WhatsApp uses for "me".
    const SELF_PHONE = "15550101000";
    const SELF_PN = `${SELF_PHONE}@s.whatsapp.net`;
    const SELF_DEVICE_PN = `${SELF_PHONE}:7@s.whatsapp.net`;
    const ME = { id: SELF_DEVICE_PN, lid: "267645534388423:7@lid", name: "Yunfan" };

    function makeSink() {
      const calls = {
        contacts: [] as WaContactInput[],
        chats: [] as WaChatInput[],
        messages: [] as WaMessageInput[],
      };
      const sink: WhatsAppSyncSink = {
        async upsertContacts(c) {
          calls.contacts.push(...c);
        },
        async upsertChats(c) {
          calls.chats.push(...c);
        },
        async upsertMessages(m) {
          calls.messages.push(...m);
        },
      };
      return { sink, calls };
    }

    it("strips the device suffix from a non-self send target", async () => {
      connectAs(ME);
      const socket = link();
      await send("5551234:9@s.whatsapp.net" as ChatId, { text: "hi" });
      expect(socket.sent).toEqual([{ jid: "5551234@s.whatsapp.net", content: { text: "hi" } }]);
    });

    it("routes a send to any self form onto the canonical phone-number JID", async () => {
      connectAs(ME);
      const socket = link();
      for (const form of [
        SELF_PN, // bare phone
        SELF_DEVICE_PN, // device-suffixed
        "267645534388423@lid", // LID
      ]) {
        await send(form as ChatId, { text: "note" });
      }
      expect(socket.sent.map(({ jid }) => jid)).toEqual([SELF_PN, SELF_PN, SELF_PN]);
    });

    it("folds self-chat messages from phone, device, and LID JIDs onto one chatJid", async () => {
      const { sink, calls } = makeSink();
      connectAs(ME, sink);
      const socket = link();

      socket.emit("messages.upsert", {
        messages: [
          makeWAMessage({
            key: { remoteJid: SELF_PN, id: "s1", fromMe: true },
          }),
          makeWAMessage({
            key: { remoteJid: SELF_DEVICE_PN, id: "s2", fromMe: true },
          }),
          makeWAMessage({ key: { remoteJid: "267645534388423@lid", id: "s3", fromMe: true } }),
        ],
      });

      expect(calls.messages.map((m) => m.chatJid)).toEqual([SELF_PN, SELF_PN, SELF_PN]);
    });

    it("seeds the self contact with the push name on connection open", async () => {
      const { sink, calls } = makeSink();
      connectAs(ME, sink);
      const socket = link();

      socket.emit("connection.update", { connection: "open" });

      expect(calls.contacts).toContainEqual(
        expect.objectContaining({ jid: SELF_PN, name: "Yunfan" }),
      );
    });
  });

  describe("saveIncomingAttachments()", () => {
    it("streams inbound media through the shared size limit", async () => {
      async function* mediaStream() {
        yield Buffer.from("image-");
        yield Buffer.from("data");
      }
      mockDownloadMediaMessage.mockResolvedValue(Readable.from(mediaStream()));

      const raw = makeWAMessage({
        message: {
          imageMessage: {
            mimetype: "image/jpeg",
            caption: "photo",
          },
        },
      });
      const attachments = await whatsappRuntime.runPromise(
        adapter.saveIncomingAttachments(imageMessage({ raw })),
      );

      expect(mockDownloadMediaMessage).toHaveBeenCalledWith(raw, "stream", {});
      expect(attachments[0].localPath).toBeTruthy();
      // Saved under the channel, the chat's own folder and the message.
      expect(attachments[0].localPath).toContain(
        join(
          "channel-attachments",
          "whatsapp",
          basename(chatAttachmentDirectory("whatsapp", "1234567890@s.whatsapp.net")),
          "wa-msg-001",
        ),
      );
      await expect(readFile(attachments[0].localPath!)).resolves.toEqual(Buffer.from("image-data"));
    });

    it("saves a file under the channel of the account it reached", async () => {
      mockDownloadMediaMessage.mockResolvedValue(Readable.from([Buffer.from("image-data")]));
      const raw = makeWAMessage({ message: { imageMessage: { mimetype: "image/jpeg" } } });
      const [saved] = await whatsappRuntime.runPromise(
        adapter.saveIncomingAttachments({ ...imageMessage({ raw }), channel: "second-number" }),
      );

      expect(saved.localPath).toContain(
        chatAttachmentDirectory("second-number", "1234567890@s.whatsapp.net"),
      );
    });

    it("fails a download that takes longer than two minutes, and stops reading it", async () => {
      // The media server keeps the download open and never finishes it. Baileys
      // pipes its response into the stream it answers.
      const response = new PassThrough();
      response.write("image-");
      mockDownloadMediaMessage.mockResolvedValue(response.pipe(new PassThrough()));

      const saved = await Effect.runPromise(
        Effect.gen(function* () {
          const saving = yield* Effect.forkChild(
            Effect.exit(adapter.saveIncomingAttachments(imageMessage({ raw: makeWAMessage({}) }))),
          );
          yield* TestClock.adjust("119 seconds");
          expect(saving.pollUnsafe()).toBeUndefined();
          yield* TestClock.adjust("1 second");
          return saving.pollUnsafe();
        }).pipe(Effect.provide(TestClock.layer())),
      );

      expect(saved).toMatchObject({ value: { _tag: "Failure" } });
      expect(response.destroyed).toBe(true);
    });

    it("keeps the attachments unsaved when the message carries no raw", async () => {
      const message = imageMessage({});
      const attachments = await whatsappRuntime.runPromise(
        adapter.saveIncomingAttachments(message),
      );

      expect(mockDownloadMediaMessage).not.toHaveBeenCalled();
      expect(attachments).toBe(message.attachments);
    });

    it("keeps the attachments unsaved when raw is not a WAMessage", async () => {
      const message = imageMessage({ raw: { channel: "whatsapp", rawEvent: null } });
      const attachments = await whatsappRuntime.runPromise(
        adapter.saveIncomingAttachments(message),
      );

      expect(mockDownloadMediaMessage).not.toHaveBeenCalled();
      expect(attachments).toBe(message.attachments);
    });

    /** An inbound image message as this transport emits it. */
    function imageMessage(extra: { raw?: unknown }): ChannelMessage {
      return {
        channel: "whatsapp",
        direction: "inbound",
        messageId: "wa-msg-001",
        chatId: "1234567890@s.whatsapp.net" as ChatId,
        senderId: "1234567890@s.whatsapp.net",
        senderDisplayName: "Bob",
        timestamp: new Date("2026-05-10T00:00:00Z"),
        text: "",
        attachments: [{ type: "image", mimeType: "image/jpeg", caption: "photo" }],
        thread: { kind: "dm" },
        ...extra,
      };
    }
  });
});

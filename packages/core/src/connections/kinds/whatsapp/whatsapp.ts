import type {
  AnyMessageContent,
  BaileysEventMap,
  WAMessage,
  WASocket,
  Contact,
  Chat,
} from "@whiskeysockets/baileys";

import type {
  ChannelMessage,
  ChatId,
  MessageReceipt,
  OutgoingAttachment,
  SendRefused,
} from "@rome-os/app-runtime";
import { Deferred, Effect, type Scope } from "effect";
import type * as connections from "../../messaging/message.js";
import { promised } from "../../promised.js";
import type { Attachment, OutgoingMessage } from "../../../types.js";
import type {
  WhatsAppSyncSink,
  WaContactInput,
  WaChatInput,
  WaMessageInput,
} from "./whatsapp-sync.js";
import {
  ATTACHMENT_DOWNLOAD_TIMEOUT_MS,
  isAttachmentTooLargeError,
  readAttachmentByteStream,
  saveIncomingAttachmentPayloads,
} from "../../inbound/attachment-files.js";

import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { addAbortSignal, type Readable } from "node:stream";
import { createLogger } from "../../../logger.js";
import {
  ALL_ATTACHMENT_TYPES,
  attachmentsToSend,
  refuseReplies,
  textToSend,
} from "../../outbound/send-refusals.js";
import { requireOnFirstUse } from "../../../lib/require-on-first-use.js";
import type { WhatsAppAuthStateHandle } from "./auth-state.js";
import {
  describeCause,
  type WhatsAppLinkError,
  WhatsAppLoggedOut,
  WhatsAppSendFailed,
} from "./errors.js";
import { whatsappRuntime } from "./run.js";
import { type OpenWhatsAppSocket, openWhatsAppSocket } from "./socket.js";

// Baileys loads when WhatsApp is first used, not with every boot.
const baileys =
  requireOnFirstUse<typeof import("@whiskeysockets/baileys")>("@whiskeysockets/baileys");

const log = createLogger("whatsapp");

const FIRST_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 60_000;

export interface WhatsAppAdapterConfig {
  /** Where the contacts, chats and messages that `accountId` syncs go. */
  syncSinkOf: (accountId: string) => WhatsAppSyncSink;
  /** The account the link is known to reach. Absent, as while pairing, it is
   *  the one the socket is signed in as. */
  accountId?: string | null;
  openSocket?: OpenWhatsAppSocket;
}

/** What a link tells whoever runs it. */
export interface WhatsAppLinkEvents {
  /** Each linking QR WhatsApp issues. An unlinked session receives a fresh one
   *  every ~20 s, and again after each reconnect, until a phone scans one; a
   *  linked session never sees one. */
  onQr?: (qr: string) => void;
  /** The socket opened as the account at this canonical address. */
  onLinked?: (selfJid: string) => void;
}

/** Calls `handler` for each `event` of `sock` until the scope closes. A payload
 *  it can't read is logged, never thrown into Baileys' own event loop. */
function hear<E extends keyof BaileysEventMap>(
  sock: WASocket,
  event: E,
  handler: (payload: BaileysEventMap[E]) => void,
): Effect.Effect<void, never, Scope.Scope> {
  const listener = (payload: BaileysEventMap[E]) => {
    try {
      handler(payload);
    } catch (err) {
      log.error("could not take a whatsapp event", { event, error: describeCause(err) });
    }
  };
  return Effect.acquireRelease(
    Effect.sync(() => sock.ev.on(event, listener)),
    () => Effect.sync(() => sock.ev.off(event, listener)),
  );
}

/** What the socket sends for `attachment`, its file read as `media`. */
function mediaContent({ type, source, caption }: OutgoingAttachment, media: Buffer) {
  const content: Record<OutgoingAttachment["type"], AnyMessageContent> = {
    image: { image: media, caption },
    video: { video: media, caption },
    audio: { audio: media, mimetype: "audio/mpeg" },
    document: {
      document: media,
      mimetype: "application/octet-stream",
      fileName: basename(source),
      caption,
    },
  };
  return content[type];
}

/**
 * The WhatsApp transport over a Baileys linked-device socket. Inbound messages
 * arrive as a Connections message whose `raw` is the Baileys `WAMessage`, so
 * the Connection integration delivers them as they are.
 */
export class WhatsAppAdapter {
  /** The socket of the link that runs now, dropped or not, else null. */
  #sock: WASocket | null = null;
  #handler?: (msg: connections.Message) => void;

  constructor(private readonly config: WhatsAppAdapterConfig) {}

  /**
   * Keeps this device linked over `auth`, opening a new socket whenever one
   * drops. It ends only by failing, or by being interrupted, which ends the
   * socket and leaves none to open later.
   */
  readonly run = Effect.fnUntraced(function* (
    this: WhatsAppAdapter,
    auth: WhatsAppAuthStateHandle,
    events: WhatsAppLinkEvents = {},
  ): Effect.fn.Return<never, WhatsAppLinkError> {
    let delay = FIRST_RECONNECT_DELAY_MS;
    const opened = () => {
      delay = FIRST_RECONNECT_DELAY_MS;
    };
    while (true) {
      yield* Effect.gen({ self: this }, function* () {
        const statusCode = yield* this.#untilDropped(auth, { ...events, opened });
        log.warn("disconnected, reconnecting", { delay, statusCode });
        const wait = delay;
        delay = Math.min(delay * 2, MAX_RECONNECT_DELAY_MS);
        // The dropped socket is let go only after the wait: Baileys may still
        // hand over messages it buffered.
        yield* Effect.sleep(wait);
      }).pipe(Effect.scoped);
    }
  });

  /** Opens a socket and hears it for as long as the scope is open. Answers the
   *  status it dropped with. */
  readonly #untilDropped = Effect.fnUntraced(function* (
    this: WhatsAppAdapter,
    auth: WhatsAppAuthStateHandle,
    events: WhatsAppLinkEvents & { opened: () => void },
  ) {
    const sock = yield* (this.config.openSocket ?? openWhatsAppSocket)(auth.state);
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        this.#sock = sock;
      }),
      () =>
        Effect.sync(() => {
          this.#sock = null;
        }),
    );
    const dropped = yield* Deferred.make<number | undefined, WhatsAppLoggedOut>();

    yield* hear(sock, "creds.update", () => {
      whatsappRuntime.runFork(
        Effect.catch(auth.save, (error) =>
          Effect.sync(() => log.error("failed to save credentials", { error: error.message })),
        ),
      );
    });

    yield* hear(sock, "connection.update", ({ connection, lastDisconnect, qr }) => {
      log.info("connection state changed", {
        connection,
        lastDisconnect: lastDisconnect?.error?.message,
        hasQr: !!qr,
      });
      if (qr) events.onQr?.(qr);
      if (connection === "open") {
        log.info("connected");
        events.opened();
        this.seedSelfContact();
        // Our *canonical* self address, not the raw socket id. `user.id`
        // carries a `:device` suffix (`<pn>:8@s.whatsapp.net`) that never matches
        // the device-stripped JIDs we persist contacts under, so it would name a
        // different account from the self contact.
        const selfJid = this.selfPnJid();
        if (selfJid) events.onLinked?.(selfJid);
      }
      if (connection === "close") {
        const cause = lastDisconnect?.error;
        const statusCode = (cause as { output?: { statusCode?: number } } | undefined)?.output
          ?.statusCode;
        Deferred.doneUnsafe(
          dropped,
          statusCode === baileys().DisconnectReason.loggedOut
            ? Effect.fail(
                new WhatsAppLoggedOut({ message: "WhatsApp unlinked this device.", cause }),
              )
            : Effect.succeed(statusCode),
        );
      }
    });

    yield* hear(sock, "messages.upsert", ({ messages }) => {
      // Mirror every message — including our own and group traffic, both of
      // which the agent pipeline below skips — into the address-book store.
      this.persistMessages(messages);
      for (const waMsg of messages) this.receive(waMsg);
    });

    // The initial history sync delivers contacts, chats, and recent messages in
    // reverse-chronological batches; the `contacts.*` / `chats.upsert` events
    // keep the mirror current afterwards. All of it flows into the account's sink.
    yield* hear(sock, "messaging-history.set", ({ contacts, chats, messages, progress }) => {
      log.info("history sync batch", {
        contacts: contacts?.length ?? 0,
        chats: chats?.length ?? 0,
        messages: messages?.length ?? 0,
        progress: progress ?? null,
      });
      this.persistContacts(contacts ?? []);
      this.persistChats(chats ?? []);
      this.persistMessages(messages ?? []);
    });
    yield* hear(sock, "contacts.upsert", (contacts) => this.persistContacts(contacts));
    yield* hear(sock, "contacts.update", (updates) => this.persistContacts(updates));
    yield* hear(sock, "chats.upsert", (chats) => this.persistChats(chats));

    return yield* Deferred.await(dropped);
  });

  /** Hands a message someone else said to the inbound handler. */
  private receive(waMsg: WAMessage): void {
    if (!this.#handler || !waMsg.message || waMsg.key.fromMe) return;
    // A reaction is an emoji pinned to another message, not an inbound turn —
    // it is mirrored into the store, but the agent should not answer it.
    if (waMsg.message.reactionMessage) return;

    try {
      const msg = this.toMessage(waMsg);
      // Protocol/system frames (sender-key distribution, app-state sync,
      // history-sync notifications) carry no text or attachments — they are
      // mirrored for completeness but are not an inbound turn.
      if (!msg.content.text && msg.content.attachments.length === 0) return;
      log.info("message received", {
        from: msg.sender.accountId,
        chatId: msg.where.chatId,
        kind: msg.where.kind,
      });
      this.#handler(msg);
    } catch (err) {
      log.error("message handler error", { messageId: waMsg.key.id, error: describeCause(err) });
    }
  }

  /**
   * Seed (or refresh) our own contact so the notes-to-self chat shows a real
   * name. WhatsApp's history sync leaves the self contact
   * nameless, and the LID-form self has no contact row at all — canonicalization
   * folds both onto the phone-number JID, which this row backs.
   */
  private seedSelfContact(): void {
    const jid = this.selfPnJid();
    const name = this.#sock?.user?.name ?? undefined;
    if (!jid) return;
    this.persistContacts([{ id: jid, name, notify: name }]);
  }

  private persistContacts(contacts: Array<Partial<Contact>>): void {
    const inputs = contacts
      .map(mapWaContact)
      .filter((c): c is WaContactInput => c !== null)
      .map((c) => ({ ...c, jid: this.canonicalJid(c.jid) }));
    this.persist("contacts", inputs, (sink) => sink.upsertContacts(inputs));
  }

  private persistChats(chats: Chat[]): void {
    const inputs = chats
      .map(mapWaChat)
      .filter((c): c is WaChatInput => c !== null)
      .map((c) => ({ ...c, jid: this.canonicalJid(c.jid) }));
    this.persist("chats", inputs, (sink) => sink.upsertChats(inputs));
  }

  private persistMessages(messages: WAMessage[]): void {
    const inputs = messages
      .map(mapWaMessage)
      .filter((m): m is WaMessageInput => m !== null)
      .map((m) => ({
        ...m,
        chatJid: this.canonicalJid(m.chatJid),
        senderJid: m.senderJid ? this.canonicalJid(m.senderJid) : null,
      }));
    this.persist("messages", inputs, (sink) => sink.upsertMessages(inputs));
  }

  /** Writes `inputs` to the store in the background. Outside the link's scope:
   *  WhatsApp does not send again what a stop would cut short. */
  private persist(
    what: string,
    inputs: readonly unknown[],
    write: (sink: WhatsAppSyncSink) => Promise<void>,
  ): void {
    if (inputs.length === 0) return;
    // Read now: the socket may be gone when the write runs.
    const sink = this.config.syncSinkOf(this.config.accountId ?? this.selfPnJid() ?? "");
    whatsappRuntime.runFork(
      Effect.tryPromise({ try: () => write(sink), catch: describeCause }).pipe(
        Effect.catch((error) =>
          Effect.sync(() => log.error(`failed to persist whatsapp ${what}`, { error })),
        ),
      ),
    );
  }

  /** Our own phone-number address (`<pn>@s.whatsapp.net`), device stripped. */
  private selfPnJid(): string | null {
    const id = this.#sock?.user?.id;
    return id ? baileys().jidNormalizedUser(id) : null;
  }

  /** Our own LID address (`<lid>@lid`), device stripped, when WhatsApp reports one. */
  private selfLidJid(): string | null {
    const lid = this.#sock?.user?.lid;
    return lid ? baileys().jidNormalizedUser(lid) : null;
  }

  /**
   * Does `jid` address us? WhatsApp gives "me" two unrelated user numbers — the
   * phone-number form and the LID form — so a single `areJidsSameUser` check
   * against `user.id` misses the LID self. Check both.
   */
  private isSelfJid(jid: string): boolean {
    const pn = this.selfPnJid();
    const lid = this.selfLidJid();
    return (
      (pn != null && baileys().areJidsSameUser(jid, pn)) ||
      (lid != null && baileys().areJidsSameUser(jid, lid))
    );
  }

  /**
   * Collapse a JID to the single form we key a conversation on. WhatsApp
   * addresses the same user up to three ways — bare phone (`<pn>@s.whatsapp.net`),
   * device-suffixed (`<pn>:7@s.whatsapp.net`), and LID (`<lid>@lid`) — and the
   * notes-to-self chat in particular shows up under all three. We strip the
   * `:device` suffix from every private JID (so a send never targets one linked
   * device, and echoes reconcile) and fold every form of "me" onto one canonical
   * self JID (the phone-number form, which is also the self contact's key) so
   * the self-chat stays unified instead of fragmenting across three threads.
   * Groups pass through untouched.
   */
  private canonicalJid(jid: string): string {
    if (!jid || baileys().isJidGroup(jid)) return jid;
    const normalized = baileys().jidNormalizedUser(jid);
    if (this.isSelfJid(normalized)) return this.selfPnJid() ?? normalized;
    return normalized;
  }

  /** Sends `message` in `chatId`: its text, then each attachment. */
  readonly send = Effect.fn("WhatsApp.send")(function* (
    this: WhatsAppAdapter,
    chatId: ChatId,
    message: OutgoingMessage,
  ): Effect.fn.Return<MessageReceipt, SendRefused | WhatsAppSendFailed> {
    if (!this.#sock) return yield* notConnected();
    const { text, attachments } = yield* Effect.tryPromise({
      try: async () => {
        refuseReplies("whatsapp", message);
        return {
          text: textToSend("whatsapp", message),
          attachments: await attachmentsToSend("whatsapp", message, {
            types: ALL_ATTACHMENT_TYPES,
            urls: false,
          }),
        };
      },
      catch: (refused) => refused as SendRefused,
    });
    const jid = this.canonicalJid(chatId);

    return yield* Effect.gen({ self: this }, function* () {
      const said = text ? yield* this.#post(jid, { text }) : undefined;
      for (const attachment of attachments) {
        // Read one at a time, so a send holds one file in memory at once.
        const media = yield* Effect.tryPromise({
          try: () => readFile(attachment.source),
          catch: sendFailed,
        });
        yield* this.#post(jid, mediaContent(attachment, media));
      }
      log.info("message sent", { threadId: chatId, jid });
      const messageId = said?.key.id;
      return { chatId, ...(messageId ? { messageId } : {}) };
    }).pipe(
      Effect.tapError((error) =>
        Effect.sync(() =>
          log.error("failed to send message", { threadId: chatId, jid, error: error.message }),
        ),
      ),
    );
  });

  /** Sends one piece over the socket open now, which a reconnect may have
   *  replaced since the last piece. */
  #post(jid: string, content: AnyMessageContent) {
    return Effect.suspend(() => {
      const sock = this.#sock;
      return sock
        ? Effect.tryPromise({ try: () => sock.sendMessage(jid, content), catch: sendFailed })
        : notConnected();
    });
  }

  onInbound(handler: (msg: connections.Message) => void): void {
    this.#handler = handler;
  }

  /** Download a message's media into the profile. Baileys decrypts it from the
   *  `WAMessage` in `raw`, so a message without one keeps its attachments
   *  unsaved. The chat's later messages wait for it, so it fails after
   *  {@link ATTACHMENT_DOWNLOAD_TIMEOUT_MS}. */
  readonly saveIncomingAttachments = Effect.fn("WhatsApp.saveIncomingAttachments")(function* (
    message: ChannelMessage,
  ): Effect.fn.Return<Attachment[], Error> {
    const [attachment, ...others] = message.attachments;
    const raw = message.raw;
    if (!attachment || !isWAMessage(raw)) return message.attachments;
    if (others.length > 0) {
      log.warn("whatsapp message has additional attachments without separate media payloads", {
        messageId: message.messageId,
        savedAttachments: 1,
        skippedAttachments: others.length,
      });
    }

    const data = yield* promised(async (signal) => {
      const media = await baileys().downloadMediaMessage(raw, "stream", {});
      // Baileys takes no signal and answers a decrypting stream that the HTTP
      // response is piped into, so ending the download ends both here.
      media.once("unpipe", (response: Readable) => response.destroy());
      return readAttachmentByteStream(addAbortSignal(signal, media));
    }).pipe(
      Effect.timeout(ATTACHMENT_DOWNLOAD_TIMEOUT_MS),
      Effect.catchIf(isAttachmentTooLargeError, (error) => {
        log.warn("whatsapp attachment too large, skipping save", {
          messageId: message.messageId,
          bytes: error.bytes,
          type: attachment.type,
          fileName: attachment.fileName ?? null,
        });
        return Effect.succeed(null);
      }),
    );
    if (!data) return message.attachments;

    return yield* promised(() =>
      saveIncomingAttachmentPayloads({ ...message, channel: "whatsapp" }, [
        { attachment, data, mimeType: attachment.mimeType, fileName: attachment.fileName },
      ]),
    );
  });

  private toMessage(waMsg: WAMessage): connections.Message {
    const remoteJid = waMsg.key.remoteJid!;
    const isGroup = remoteJid.endsWith("@g.us");
    const chatId = this.canonicalJid(remoteJid);
    const content = describeContent(waMsg.message);

    return {
      id: waMsg.key.id!,
      where: { chatId: chatId as ChatId, kind: isGroup ? "group" : "direct" },
      sender: {
        accountId: isGroup ? this.canonicalJid(waMsg.key.participant ?? remoteJid) : chatId,
        ...(waMsg.pushName ? { name: waMsg.pushName } : {}),
      },
      content: { text: content.text ?? "", attachments: this.extractAttachments(waMsg) },
      receivedBy: this.selfPnJid() ?? "",
      saidAt: new Date((waMsg.messageTimestamp as number) * 1000),
      raw: waMsg,
    };
  }

  private extractAttachments(waMsg: WAMessage): Attachment[] {
    const attachments: Attachment[] = [];
    const msg = unwrapMessageContent(waMsg.message);
    if (!msg) return attachments;

    if (msg.imageMessage) {
      attachments.push({
        type: "image",
        mimeType: msg.imageMessage.mimetype ?? undefined,
        caption: msg.imageMessage.caption ?? undefined,
      });
    }

    if (msg.videoMessage) {
      attachments.push({
        type: "video",
        mimeType: msg.videoMessage.mimetype ?? undefined,
        caption: msg.videoMessage.caption ?? undefined,
      });
    }

    if (msg.audioMessage) {
      attachments.push({
        type: "audio",
        mimeType: msg.audioMessage.mimetype ?? undefined,
      });
    }

    if (msg.documentMessage) {
      attachments.push({
        type: "document",
        mimeType: msg.documentMessage.mimetype ?? undefined,
        fileName: msg.documentMessage.fileName ?? undefined,
        caption: msg.documentMessage.caption ?? undefined,
      });
    }

    if (msg.stickerMessage) {
      attachments.push({
        type: "sticker",
        mimeType: msg.stickerMessage.mimetype ?? undefined,
      });
    }

    return attachments;
  }
}

function notConnected(): WhatsAppSendFailed {
  return new WhatsAppSendFailed({ message: "WhatsApp not connected" });
}

function sendFailed(cause: unknown): WhatsAppSendFailed {
  return new WhatsAppSendFailed({ message: describeCause(cause), cause });
}

/** A Baileys message with content to download from, as `raw` carries it on an
 *  inbound message this transport emitted. */
function isWAMessage(value: unknown): value is WAMessage {
  if (!value || typeof value !== "object") return false;
  const { key, message } = value as { key?: unknown; message?: unknown };
  return !!key && typeof key === "object" && !!message && typeof message === "object";
}

// WhatsApp timestamps arrive as unix seconds, either a plain number or a
// protobuf Long ({ toNumber() }). Normalize both to a number of seconds.
function toSeconds(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value === "number") return value;
  if (
    typeof value === "object" &&
    typeof (value as { toNumber?: unknown }).toNumber === "function"
  ) {
    return (value as { toNumber(): number }).toNumber();
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Map a Baileys contact (or a partial `contacts.update`) to a store DTO. */
export function mapWaContact(c: Partial<Contact>): WaContactInput | null {
  if (!c.id) return null;
  // imgUrl is a real URL, the sentinel string 'changed', or null — only keep URLs.
  const imgUrl = typeof c.imgUrl === "string" && c.imgUrl !== "changed" ? c.imgUrl : null;
  return {
    jid: c.id,
    phoneNumber: normalizeWaPhoneIdentifier(c.phoneNumber ?? c.id),
    name: c.name ?? null,
    notify: c.notify ?? null,
    verifiedName: c.verifiedName ?? null,
    imgUrl,
  };
}

function normalizeWaPhoneIdentifier(value: string | null | undefined): string | null {
  if (!value) return null;
  if (value.endsWith("@lid") || value.endsWith("@g.us")) return null;
  const user = value.replace(/@s\.whatsapp\.net$/, "").replace(/:.+$/, "");
  const digits = user.replace(/\D/g, "");
  return digits.length > 0 ? digits : null;
}

/** Map a Baileys chat to a store DTO. */
export function mapWaChat(c: Chat): WaChatInput | null {
  if (!c.id) return null;
  const lastSeconds = toSeconds(c.conversationTimestamp);
  return {
    jid: c.id,
    name: c.name ?? null,
    isGroup: c.id.endsWith("@g.us"),
    lastMessageAt: lastSeconds == null ? null : new Date(lastSeconds * 1000),
    unreadCount: typeof c.unreadCount === "number" ? c.unreadCount : null,
    archived: c.archived ?? null,
  };
}

interface MessageContentSummary {
  type: string;
  text: string | null;
  hasMedia: boolean;
  /** Reaction target message id (`type === "reaction"` only); null otherwise. */
  reactsToId: string | null;
}

type WaMessageContent = NonNullable<WAMessage["message"]>;

function firstText(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const text = value.trim();
    if (text.length > 0) return text;
  }
  return null;
}

function labeledText(label: string, ...values: unknown[]): string {
  const text = firstText(...values);
  return text ? `${label}: ${text}` : label;
}

function summarizeLocation(label: string, location: unknown): string {
  if (!location || typeof location !== "object") return label;
  const r = location as Record<string, unknown>;
  const text = firstText(r.name, r.address, r.comment);
  if (text) return `${label}: ${text}`;
  if (typeof r.degreesLatitude === "number" && typeof r.degreesLongitude === "number") {
    return `${label}: ${r.degreesLatitude}, ${r.degreesLongitude}`;
  }
  return label;
}

function unwrapMessageContent(message: WAMessage["message"]): WaMessageContent | null {
  let current = message ?? null;
  for (let i = 0; i < 5 && current; i += 1) {
    const next =
      current.ephemeralMessage?.message ??
      current.viewOnceMessage?.message ??
      current.documentWithCaptionMessage?.message ??
      current.viewOnceMessageV2?.message ??
      current.viewOnceMessageV2Extension?.message ??
      current.editedMessage?.message ??
      current.groupMentionedMessage?.message ??
      current.botInvokeMessage?.message ??
      current.botTaskMessage?.message ??
      current.questionMessage?.message ??
      current.questionReplyMessage?.message ??
      current.groupStatusMentionMessage?.message ??
      current.pollCreationMessageV4?.message ??
      current.statusAddYours?.message ??
      current.groupStatusMessage?.message ??
      current.limitSharingMessage?.message ??
      current.groupStatusMessageV2?.message ??
      current.botForwardedMessage?.message;
    if (!next || next === current) break;
    current = next;
  }
  return current;
}

function contentKey(message: WaMessageContent): string | null {
  for (const key of Object.keys(message)) {
    if (key === "messageContextInfo") continue;
    const value = (message as Record<string, unknown>)[key];
    if (value != null) return key;
  }
  return null;
}

function humanizeContentKey(key: string | null): string {
  if (!key) return "unknown";
  return key
    .replace(/Message$/u, "")
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/\s+/gu, " ")
    .toLowerCase();
}

function isProtocolOnlyMessage(message: WaMessageContent): boolean {
  if (
    message.senderKeyDistributionMessage ||
    message.fastRatchetKeySenderKeyDistributionMessage ||
    message.messageHistoryBundle ||
    message.messageHistoryNotice ||
    message.stickerSyncRmrMessage ||
    message.encReactionMessage ||
    message.encCommentMessage ||
    message.secretEncryptedMessage
  ) {
    return true;
  }

  const protocol = message.protocolMessage;
  if (!protocol) return false;
  if (protocol.editedMessage) return false;
  const protocolType = Number(protocol.type);
  return (
    protocol.historySyncNotification != null ||
    protocol.appStateSyncKeyShare != null ||
    protocol.appStateSyncKeyRequest != null ||
    protocol.initialSecurityNotificationSettingSync != null ||
    protocol.appStateFatalExceptionNotification != null ||
    protocol.peerDataOperationRequestMessage != null ||
    protocol.peerDataOperationRequestResponseMessage != null ||
    protocol.cloudApiThreadControlNotification != null ||
    protocol.lidMigrationMappingSyncMessage != null ||
    [3, 4, 5, 6, 7, 8, 9, 10, 16, 17, 21, 22, 28, 29].includes(protocolType)
  );
}

function describeContent(message: WAMessage["message"]): MessageContentSummary {
  const content = unwrapMessageContent(message);
  if (!content) return { type: "protocol", text: null, hasMedia: false, reactsToId: null };
  if (isProtocolOnlyMessage(content)) {
    return { type: "protocol", text: null, hasMedia: false, reactsToId: null };
  }
  // A reaction is just an emoji (`text`) pinned to another message — render it
  // attached to that message, never as a bubble of its own. An empty emoji is a
  // reaction removal, dropped upstream in mapWaMessage.
  if (content.reactionMessage) {
    return {
      type: "reaction",
      text: content.reactionMessage.text ?? null,
      hasMedia: false,
      reactsToId: content.reactionMessage.key?.id ?? null,
    };
  }
  if (content.conversation) {
    return { type: "text", text: content.conversation, hasMedia: false, reactsToId: null };
  }
  if (content.extendedTextMessage?.text) {
    return {
      type: "text",
      text: content.extendedTextMessage.text,
      hasMedia: false,
      reactsToId: null,
    };
  }
  if (content.imageMessage) {
    return {
      type: "image",
      text: content.imageMessage.caption ?? null,
      hasMedia: true,
      reactsToId: null,
    };
  }
  if (content.videoMessage) {
    return {
      type: "video",
      text: content.videoMessage.caption ?? null,
      hasMedia: true,
      reactsToId: null,
    };
  }
  if (content.audioMessage) {
    return { type: "audio", text: null, hasMedia: true, reactsToId: null };
  }
  if (content.documentMessage) {
    return {
      type: "document",
      text: content.documentMessage.caption ?? content.documentMessage.fileName ?? null,
      hasMedia: true,
      reactsToId: null,
    };
  }
  if (content.stickerMessage) {
    return { type: "sticker", text: null, hasMedia: true, reactsToId: null };
  }
  if (content.ptvMessage) {
    return {
      type: "video",
      text: content.ptvMessage.caption ?? "Video message",
      hasMedia: true,
      reactsToId: null,
    };
  }
  if (content.contactMessage) {
    return {
      type: "contact",
      text: labeledText("Contact", content.contactMessage.displayName),
      hasMedia: false,
      reactsToId: null,
    };
  }
  if (content.contactsArrayMessage) {
    const count = content.contactsArrayMessage.contacts?.length ?? 0;
    return {
      type: "contact",
      text: labeledText(
        `${count || "Multiple"} contacts`,
        content.contactsArrayMessage.displayName,
      ),
      hasMedia: false,
      reactsToId: null,
    };
  }
  if (content.locationMessage) {
    return {
      type: "location",
      text: summarizeLocation("Location", content.locationMessage),
      hasMedia: false,
      reactsToId: null,
    };
  }
  if (content.liveLocationMessage) {
    return {
      type: "location",
      text: summarizeLocation("Live location", content.liveLocationMessage),
      hasMedia: false,
      reactsToId: null,
    };
  }
  if (content.groupInviteMessage) {
    return {
      type: "group_invite",
      text: labeledText(
        "Group invite",
        content.groupInviteMessage.caption,
        content.groupInviteMessage.groupName,
      ),
      hasMedia: Boolean(content.groupInviteMessage.jpegThumbnail),
      reactsToId: null,
    };
  }
  if (content.templateButtonReplyMessage) {
    return {
      type: "interactive_response",
      text: labeledText(
        "Button reply",
        content.templateButtonReplyMessage.selectedDisplayText,
        content.templateButtonReplyMessage.selectedId,
      ),
      hasMedia: false,
      reactsToId: null,
    };
  }
  if (content.buttonsResponseMessage) {
    return {
      type: "interactive_response",
      text: labeledText(
        "Button reply",
        content.buttonsResponseMessage.selectedDisplayText,
        content.buttonsResponseMessage.selectedButtonId,
      ),
      hasMedia: false,
      reactsToId: null,
    };
  }
  if (content.listResponseMessage) {
    return {
      type: "interactive_response",
      text: labeledText(
        "List reply",
        content.listResponseMessage.title,
        content.listResponseMessage.description,
        content.listResponseMessage.singleSelectReply?.selectedRowId,
      ),
      hasMedia: false,
      reactsToId: null,
    };
  }
  if (
    content.pollCreationMessage ||
    content.pollCreationMessageV2 ||
    content.pollCreationMessageV3
  ) {
    const poll =
      content.pollCreationMessage ?? content.pollCreationMessageV2 ?? content.pollCreationMessageV3;
    return {
      type: "poll",
      text: labeledText("Poll", poll?.name),
      hasMedia: false,
      reactsToId: null,
    };
  }
  if (content.pollUpdateMessage) {
    return { type: "poll_update", text: "Poll vote", hasMedia: false, reactsToId: null };
  }
  if (content.pollResultSnapshotMessage || content.pollResultSnapshotMessageV3) {
    const poll = content.pollResultSnapshotMessage ?? content.pollResultSnapshotMessageV3;
    return {
      type: "poll_result",
      text: labeledText("Poll result", poll?.name),
      hasMedia: false,
      reactsToId: null,
    };
  }
  if (content.productMessage) {
    return {
      type: "product",
      text: labeledText(
        "Product",
        content.productMessage.body,
        content.productMessage.footer,
        content.productMessage.product?.title,
        content.productMessage.product?.description,
        content.productMessage.catalog?.title,
        content.productMessage.catalog?.description,
      ),
      hasMedia: true,
      reactsToId: null,
    };
  }
  if (content.orderMessage) {
    return {
      type: "order",
      text: labeledText("Order", content.orderMessage.message, content.orderMessage.orderTitle),
      hasMedia: Boolean(content.orderMessage.thumbnail),
      reactsToId: null,
    };
  }
  if (content.invoiceMessage) {
    return {
      type: "invoice",
      text: labeledText("Invoice", content.invoiceMessage.note, content.invoiceMessage.token),
      hasMedia: false,
      reactsToId: null,
    };
  }
  if (content.paymentInviteMessage) {
    return { type: "payment", text: "Payment invite", hasMedia: false, reactsToId: null };
  }
  if (content.eventMessage) {
    return {
      type: "event",
      text: labeledText(
        content.eventMessage.isCanceled ? "Canceled event" : "Event",
        content.eventMessage.name,
        content.eventMessage.description,
        content.eventMessage.location?.name,
      ),
      hasMedia: false,
      reactsToId: null,
    };
  }
  if (content.scheduledCallCreationMessage) {
    return {
      type: "call",
      text: labeledText("Scheduled call", content.scheduledCallCreationMessage.title),
      hasMedia: false,
      reactsToId: null,
    };
  }
  if (content.scheduledCallEditMessage) {
    return { type: "call", text: "Scheduled call updated", hasMedia: false, reactsToId: null };
  }
  if (content.callLogMesssage || content.call || content.bcallMessage) {
    return { type: "call", text: "Call", hasMedia: false, reactsToId: null };
  }
  if (content.keepInChatMessage) {
    return { type: "chat_action", text: "Kept message in chat", hasMedia: false, reactsToId: null };
  }
  if (content.pinInChatMessage) {
    return { type: "chat_action", text: "Pinned message", hasMedia: false, reactsToId: null };
  }
  if (content.requestPhoneNumberMessage) {
    return {
      type: "phone_request",
      text: "Phone number requested",
      hasMedia: false,
      reactsToId: null,
    };
  }
  if (content.protocolMessage?.editedMessage) {
    return describeContent(content.protocolMessage.editedMessage);
  }
  if (content.protocolMessage?.type === 0) {
    return { type: "message_revoked", text: "Message deleted", hasMedia: false, reactsToId: null };
  }
  if (content.protocolMessage?.type === 11) {
    return { type: "phone_share", text: "Phone number shared", hasMedia: false, reactsToId: null };
  }
  if (content.protocolMessage?.type === 23) {
    return { type: "reminder", text: "Reminder", hasMedia: false, reactsToId: null };
  }
  if (content.newsletterAdminInviteMessage) {
    return {
      type: "newsletter_invite",
      text: labeledText(
        "Newsletter invite",
        content.newsletterAdminInviteMessage.caption,
        content.newsletterAdminInviteMessage.newsletterName,
      ),
      hasMedia: Boolean(content.newsletterAdminInviteMessage.jpegThumbnail),
      reactsToId: null,
    };
  }
  if (content.newsletterFollowerInviteMessageV2) {
    return {
      type: "newsletter_invite",
      text: labeledText(
        "Newsletter invite",
        content.newsletterFollowerInviteMessageV2.caption,
        content.newsletterFollowerInviteMessageV2.newsletterName,
      ),
      hasMedia: Boolean(content.newsletterFollowerInviteMessageV2.jpegThumbnail),
      reactsToId: null,
    };
  }
  if (content.questionResponseMessage) {
    return {
      type: "question_response",
      text: labeledText("Question response", content.questionResponseMessage.text),
      hasMedia: false,
      reactsToId: null,
    };
  }
  if (content.statusQuestionAnswerMessage) {
    return {
      type: "question_response",
      text: labeledText("Status answer", content.statusQuestionAnswerMessage.text),
      hasMedia: false,
      reactsToId: null,
    };
  }

  const key = contentKey(content);
  return {
    type: "unsupported",
    text: `Unsupported WhatsApp ${humanizeContentKey(key)} message`,
    hasMedia: false,
    reactsToId: null,
  };
}

/**
 * Map a Baileys message to a store DTO. Returns null for stubs without a key,
 * remote JID, timestamp, or renderable content (e.g. protocol/receipt frames).
 */
export function mapWaMessage(m: WAMessage): WaMessageInput | null {
  const id = m.key?.id;
  const chatJid = m.key?.remoteJid;
  if (!id || !chatJid || !m.message) return null;
  const seconds = toSeconds(m.messageTimestamp);
  if (seconds == null) return null;
  const { type, text, hasMedia, reactsToId } = describeContent(m.message);
  // A reaction with no emoji is a removal — nothing to render or attach.
  if (type === "reaction" && !text) return null;
  // Contentless protocol/system frames — sender-key distribution, app-state
  // sync, history-sync notifications, peer-data ops — are not part of the
  // visible conversation. Unknown-but-visible payloads intentionally fall back
  // to an "unsupported" summary instead of disappearing.
  if (type === "protocol") return null;
  return {
    id,
    chatJid,
    senderJid: m.key.participant ?? (m.key.fromMe ? null : chatJid),
    fromMe: Boolean(m.key.fromMe),
    timestamp: new Date(seconds * 1000),
    type,
    text,
    hasMedia,
    pushName: m.pushName ?? null,
    reactsToId,
  };
}

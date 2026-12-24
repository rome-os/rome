import { Effect, type Scope } from "effect";
import type { Api, TelegramClient } from "telegram";
import {
  ALL_ATTACHMENT_TYPES,
  attachmentsToSend,
  numericReplyTo,
  textToSend,
} from "../../outbound/send-refusals.js";
import type { NewMessageEvent } from "telegram/events/NewMessage.js";
import type { StringSession } from "telegram/sessions/StringSession.js";
import type { ChannelMessage, ChatId, MessageReceipt } from "@rome-os/app-runtime";
import type * as connections from "../../messaging/message.js";
import { promised } from "../../promised.js";
import type { Attachment, OutgoingMessage } from "../../../types.js";
import { createLogger } from "../../../logger.js";
import { readFile } from "node:fs/promises";
import {
  AttachmentTooLargeError,
  isAttachmentTooLargeError,
  MAX_ATTACHMENT_BYTES,
  saveIncomingAttachmentPayloads,
} from "../../inbound/attachment-files.js";
import { requireOnFirstUse } from "../../../lib/require-on-first-use.js";
import { splitMarkdown, TELEGRAM_TEXT_LIMIT, tablesAsLists } from "../telegram/telegram-text.js";

// GramJS loads when a Telegram account first connects, not with every boot.
const telegram = requireOnFirstUse<typeof import("telegram")>("telegram");
const newMessageModule = requireOnFirstUse<typeof import("telegram/events/NewMessage.js")>(
  "telegram/events/NewMessage.js",
);

// GramJS modules import each other in a cycle that only resolves when the
// package root loads first, so a submodule never loads ahead of it.
function newMessageEvents(): typeof import("telegram/events/NewMessage.js") {
  telegram();
  return newMessageModule();
}

function stringSessions(): typeof import("telegram").sessions {
  return telegram().sessions;
}

const log = createLogger("telegram-user");
type SimpleEntity = string | number;

/**
 * A connected Telegram user account — the full login output. Every field is a
 * credential (`apiId`/`apiHash`/`sessionString`), identity (`userId`/`username`/
 * `displayName`/`phoneNumber`), or the connect timestamp; there is no config, so
 * this is NEVER persisted to a settings row. The login ceremony
 * returns it to the route, which splits it into the grant's credential material
 * and profile and writes both into the ledger via a single `grant`.
 */
export interface TelegramUserSettings {
  apiId: number;
  apiHash: string;
  sessionString: string;
  phoneNumber: string;
  userId: string;
  username: string | null;
  displayName: string;
  connectedAt: string;
}

/** The outcome of submitting the phone code: the connected account, or a signal
 *  that Telegram two-step verification (2FA) is required (carrying its hint). */
export type TelegramUserLoginOutcome =
  | {
      status: "connected";
      /** The full connected account — the setup turns it into the
       *  `session` grant's credential material + profile and writes both to the
       *  ledger in one terminal write. Carries secrets (`sessionString`/`apiHash`);
       *  only the non-secret identity ever crosses to a client. */
      account: TelegramUserSettings;
    }
  | {
      status: "password_required";
      passwordHint: string | null;
    };

/** One interactive login over a throwaway client and an empty session. A
 *  request Telegram refuses can be made again. */
export interface TelegramUserLogin {
  /** Connects and asks for the phone code of `phoneNumber`. Answers whether
   *  Telegram delivered the code in-app (vs SMS). */
  sendCode(phoneNumber: string): Effect.Effect<{ isCodeViaApp: boolean }, TelegramUserAuthError>;
  /** Submits the phone code. Answers with the connected account, or that
   *  two-step verification is required. */
  submitCode(code: string): Effect.Effect<TelegramUserLoginOutcome, TelegramUserAuthError>;
  /** Submits the two-step verification password. */
  submitPassword(password: string): Effect.Effect<TelegramUserSettings, TelegramUserAuthError>;
}

export interface TelegramUserDialogSummary {
  id: string;
  title: string;
  type: "private" | "group";
  unreadCount: number;
  archived: boolean;
  pinned: boolean;
}

/** Telegram refused a step of a login, or could not be reached for it. */
export class TelegramUserAuthError extends Error {}

/** GramJS RPC error messages that mean the stored session is no longer valid —
 *  the account revoked it or the auth key was unregistered. The registry maps
 *  these (and any 401/UnauthorizedError) to a refused `session` credential. */
const TELEGRAM_USER_SESSION_REVOKED_MESSAGES = new Set([
  "AUTH_KEY_UNREGISTERED",
  "SESSION_REVOKED",
  "USER_DEACTIVATED",
  "AUTH_KEY_DUPLICATED",
]);

/**
 * True iff `err` signals a refused Telegram user session (GramJS 401
 * UnauthorizedError, an AUTH_KEY_UNREGISTERED / SESSION_REVOKED RPC error, or
 * the adapter's own "session is not authorized" guard). This is the ONLY
 * telegram_user signal that maps to grant state; every other
 * transport failure is a `Disconnected`.
 */
export function isTelegramUserSessionRejected(err: unknown): boolean {
  if (err instanceof TelegramUserSessionNotAuthorizedError) return true;
  if (typeof err !== "object" || err === null) return false;
  const code = (err as { code?: unknown }).code;
  if (code === 401) return true;
  const message = (err as { errorMessage?: unknown }).errorMessage;
  return typeof message === "string" && TELEGRAM_USER_SESSION_REVOKED_MESSAGES.has(message);
}

/** What {@link TelegramUserAdapter.probe} fails with when Telegram answers that the
 *  stored session is no longer authorized — a refused `session` credential. */
export class TelegramUserSessionNotAuthorizedError extends Error {
  constructor() {
    super("Stored Telegram user session is not authorized");
    this.name = "TelegramUserSessionNotAuthorizedError";
  }
}

/**
 * The Telegram user-account transport. Inbound messages arrive as a
 * Connections message whose `raw` is the GramJS `Api.Message`, so the
 * Connection integration delivers them as they are.
 */
export class TelegramUserAdapter {
  private client: TelegramClient;

  constructor(private settings: TelegramUserSettings) {
    this.client = createTelegramClient(settings.apiId, settings.apiHash, settings.sessionString);
  }

  /** The client connected, until the scope closes. */
  readonly connection: Effect.Effect<void, Error, Scope.Scope> = Effect.gen(
    { self: this },
    function* () {
      // Before the connect, so one stopped or failed halfway is ended too.
      yield* Effect.addFinalizer(() => Effect.promise(() => this.client.disconnect()));
      yield* promised(() => this.client.connect());
      log.info("telegram user adapter connected", { userId: this.settings.userId });
    },
  );

  /**
   * Asks Telegram whether the session is still authorized, and fails with
   * `TelegramUserSessionNotAuthorizedError` when it is not. GramJS user
   * sessions die silently: the account can revoke one while the socket stays
   * open and no NewMessage ever arrives.
   */
  readonly probe: Effect.Effect<void, Error> = Effect.gen({ self: this }, function* () {
    const authorized = yield* promised(() => this.client.checkAuthorization());
    if (!authorized) return yield* Effect.fail(new TelegramUserSessionNotAuthorizedError());
  });

  /** Hands every new message to `deliver` while the client is connected. */
  listen(deliver: (message: connections.Message) => void): void {
    this.client.addEventHandler(
      (event: NewMessageEvent) => {
        try {
          deliver(this.normalizeMessage(event.message));
        } catch (err) {
          log.error("telegram user message handler error", { error: safeErrorMessage(err) });
        }
      },
      new (newMessageEvents().NewMessage)({ incoming: true }),
    );
  }

  send = Effect.fn("TelegramUserAdapter.send")(function* (
    this: TelegramUserAdapter,
    chatId: ChatId,
    message: OutgoingMessage,
  ) {
    const threadId: string = chatId;
    const entity = entityFromThreadId(threadId);
    const { text, replyTo, attachments } = yield* promised(async () => ({
      text: textToSend("telegram_user", message),
      replyTo: numericReplyTo("telegram_user", message.replyToMessageId),
      attachments: await attachmentsToSend("telegram_user", message, {
        types: ALL_ATTACHMENT_TYPES,
        urls: true,
      }),
    }));

    let messageId: string | undefined;
    if (text) {
      // One message holds 4096 characters, so a longer text goes as several,
      // the first quoting the message it replies to.
      const chunks = splitMarkdown(
        tablesAsLists(text),
        (chunk) => chunk.length <= TELEGRAM_TEXT_LIMIT,
      );
      for (const [index, chunk] of chunks.entries()) {
        const sent = yield* promised(() =>
          this.client.sendMessage(entity, {
            message: chunk,
            replyTo: index === 0 ? replyTo : undefined,
          }),
        );
        messageId ??= String(sent.id);
      }
    }

    // With no text, the first attachment carries the quote.
    for (const [index, attachment] of attachments.entries()) {
      yield* promised(() =>
        this.client.sendMessage(entity, {
          message: attachment.caption,
          file: attachment.source,
          replyTo: !text && index === 0 ? replyTo : undefined,
        }),
      );
    }

    log.info("telegram user message sent", { threadId });
    return { chatId, ...(messageId ? { messageId } : {}) } satisfies MessageReceipt;
  });

  /** Download a message's media into the profile. The media lives on the
   *  GramJS `Api.Message` in `raw`, so a message without one keeps its
   *  attachments as they are. Only the first attachment is saved, because a
   *  GramJS message carries one media payload. */
  async saveIncomingAttachments(message: ChannelMessage): Promise<Attachment[]> {
    const event = message.raw;
    if (message.attachments.length === 0 || !(event instanceof telegram().Api.Message)) {
      return message.attachments;
    }

    const expectedBytes = telegramUserMediaSizeBytes(event);
    if (expectedBytes !== undefined && expectedBytes > MAX_ATTACHMENT_BYTES) {
      log.warn("telegram user attachment too large, skipping save", {
        messageId: message.messageId,
        bytes: expectedBytes,
      });
      return message.attachments;
    }

    let downloaded: string | Buffer | undefined;
    try {
      downloaded = await this.client.downloadMedia(event, {
        progressCallback(downloadedBytes) {
          const bytes = numericTelegramSize(downloadedBytes);
          if (bytes !== undefined && bytes > MAX_ATTACHMENT_BYTES) {
            throw new AttachmentTooLargeError(bytes);
          }
        },
      });
    } catch (err) {
      if (!isAttachmentTooLargeError(err)) throw err;
      log.warn("telegram user attachment too large, skipping save", {
        messageId: message.messageId,
        bytes: err.bytes,
      });
      return message.attachments;
    }
    if (!downloaded) return message.attachments;

    const data = Buffer.isBuffer(downloaded) ? downloaded : await readFile(downloaded);
    if (data.byteLength > MAX_ATTACHMENT_BYTES) {
      log.warn("telegram user attachment too large, skipping save", {
        messageId: message.messageId,
        bytes: data.byteLength,
      });
      return message.attachments;
    }
    const attachment = message.attachments[0];
    if (!attachment) return message.attachments;
    if (message.attachments.length > 1) {
      log.warn("telegram user message has additional attachments without separate media payloads", {
        messageId: message.messageId,
        savedAttachments: 1,
        skippedAttachments: message.attachments.length - 1,
      });
    }

    return saveIncomingAttachmentPayloads({ ...message, channel: "telegram_user" }, [
      {
        attachment,
        data,
        mimeType: telegramUserMediaMimeType(event) ?? attachment.mimeType,
        fileName: telegramUserMediaFileName(event),
      },
    ]);
  }

  async listDialogs(limit = 50): Promise<TelegramUserDialogSummary[]> {
    const dialogs = await this.client.getDialogs({ limit });
    return dialogs
      .map((dialog) => ({
        id: dialog.id?.toString() ?? "",
        title: dialog.title ?? dialog.name ?? dialog.id?.toString() ?? "Untitled chat",
        type: dialog.isUser ? ("private" as const) : ("group" as const),
        unreadCount: dialog.unreadCount,
        archived: dialog.archived,
        pinned: dialog.pinned,
      }))
      .filter((dialog) => dialog.id.length > 0);
  }

  private normalizeMessage(message: Api.Message): connections.Message {
    const threadId = peerToThreadId(message.peerId);
    const fromId = message.fromId ? peerToThreadId(message.fromId) : threadId;
    const isOutgoing = message.out === true;
    // A sender's name is known only for the guardian's own lines: a live
    // message carries no name, and an id would read as a name to every
    // consumer.
    const senderDisplayName = isOutgoing ? this.settings.displayName : undefined;
    return {
      id: String(message.id),
      // A private chat's peer is the other user; a group's or channel's is the chat.
      where: {
        chatId: threadId as ChatId,
        kind: message.peerId instanceof telegram().Api.PeerUser ? "direct" : "group",
      },
      sender: {
        accountId: isOutgoing ? this.settings.userId : fromId,
        ...(senderDisplayName ? { name: senderDisplayName } : {}),
      },
      content: {
        text: message.message ?? "",
        attachments: extractTelegramAttachments(message.media),
      },
      receivedBy: this.settings.userId,
      ...(message.replyTo?.replyToMsgId
        ? { replyTo: { messageId: String(message.replyTo.replyToMsgId) } }
        : {}),
      saidAt: new Date((message.date ?? Math.floor(Date.now() / 1000)) * 1000),
      raw: message,
    };
  }
}

/** Opens an interactive login, whose client is disconnected with the scope. */
export const openTelegramUserLogin = Effect.fnUntraced(function* (
  apiId: number,
  apiHash: string,
): Effect.fn.Return<TelegramUserLogin, never, Scope.Scope> {
  const { client, session } = yield* Effect.acquireRelease(
    Effect.sync(() => createTelegramClientWithSession(apiId, apiHash, "")),
    ({ client }) =>
      Effect.promise(() =>
        client.disconnect().catch((err: unknown) => {
          log.warn("telegram client disconnect failed", { error: safeErrorMessage(err) });
        }),
      ),
  );
  return telegramUserLogin(client, session, { apiId, apiHash });
});

/** A login over `client`, which writes its keys to `session`. */
export function telegramUserLogin(
  client: Pick<TelegramClient, "connect" | "sendCode" | "invoke" | "signInWithPassword">,
  session: Pick<StringSession, "save">,
  app: { apiId: number; apiHash: string },
): TelegramUserLogin {
  let phone = { number: "", codeHash: "" };

  const asked = <A>(call: () => Promise<A>, fallback: string) =>
    Effect.tryPromise({
      try: call,
      catch: (err) => new TelegramUserAuthError(safeErrorMessage(err) || fallback),
    });

  const accountOf = (
    user: Api.TypeUser,
  ): Effect.Effect<TelegramUserSettings, TelegramUserAuthError> => {
    if (!(user instanceof telegram().Api.User)) {
      return Effect.fail(new TelegramUserAuthError("Telegram login did not return a user account"));
    }
    const names = [user.firstName, user.lastName].filter(Boolean);
    return Effect.succeed({
      ...app,
      sessionString: session.save(),
      phoneNumber: phone.number,
      connectedAt: new Date().toISOString(),
      userId: user.id.toString(),
      username: user.username ? `@${user.username}` : null,
      displayName: names.length > 0 ? names.join(" ") : (user.username ?? user.id.toString()),
    });
  };

  return {
    sendCode: (number) =>
      asked(async () => {
        await client.connect();
        const code = await client.sendCode(app, number);
        phone = { number, codeHash: code.phoneCodeHash };
        return { isCodeViaApp: code.isCodeViaApp };
      }, "Failed to start Telegram user login"),

    submitCode: (code) =>
      Effect.gen(function* () {
        const result = yield* asked(async () => {
          try {
            return await client.invoke(
              new (telegram().Api.auth.SignIn)({
                phoneNumber: phone.number,
                phoneCodeHash: phone.codeHash,
                phoneCode: code,
              }),
            );
          } catch (err) {
            if (!isTelegramError(err, "SESSION_PASSWORD_NEEDED")) throw err;
            return await client.invoke(new (telegram().Api.account.GetPassword)());
          }
        }, "Failed to complete Telegram user login");
        if (result instanceof telegram().Api.account.Password) {
          return { status: "password_required" as const, passwordHint: result.hint ?? null };
        }
        if (result instanceof telegram().Api.auth.AuthorizationSignUpRequired) {
          return yield* Effect.fail(
            new TelegramUserAuthError("Telegram signup is not supported by Rome"),
          );
        }
        return { status: "connected" as const, account: yield* accountOf(result.user) };
      }),

    submitPassword: (password) =>
      asked(async () => {
        let refused: Error | null = null;
        try {
          return await client.signInWithPassword(app, {
            password: async () => password,
            onError: async (err) => {
              refused = err;
              log.warn("telegram user password login failed", { error: safeErrorMessage(err) });
              // True stops GramJS, which would try the same password again; the
              // setup asks for another one instead.
              return true;
            },
          });
        } catch (err) {
          throw refused ?? err;
        }
      }, "Failed to complete Telegram user 2FA login").pipe(Effect.flatMap(accountOf)),
  };
}

function createTelegramClient(
  apiId: number,
  apiHash: string,
  sessionString: string,
): TelegramClient {
  return createTelegramClientWithSession(apiId, apiHash, sessionString).client;
}

function createTelegramClientWithSession(
  apiId: number,
  apiHash: string,
  sessionString: string,
): { client: TelegramClient; session: StringSession } {
  const session = new (stringSessions().StringSession)(sessionString);
  const client = new (telegram().TelegramClient)(session, apiId, apiHash, {
    connectionRetries: 5,
  });
  return { client, session };
}

function entityFromThreadId(threadId: string): SimpleEntity {
  if (/^-?\d+$/.test(threadId)) {
    const value = Number(threadId);
    if (Number.isSafeInteger(value)) return value;
  }
  return threadId;
}

function peerToThreadId(peer: Api.TypePeer | undefined): string {
  if (peer instanceof telegram().Api.PeerUser) {
    return peer.userId.toString();
  }
  if (peer instanceof telegram().Api.PeerChat) {
    return `-${peer.chatId.toString()}`;
  }
  if (peer instanceof telegram().Api.PeerChannel) {
    return `-100${peer.channelId.toString()}`;
  }
  return "unknown";
}

function extractTelegramAttachments(media: Api.TypeMessageMedia | undefined): Attachment[] {
  if (!media) return [];
  if (media instanceof telegram().Api.MessageMediaPhoto) {
    return [{ type: "image" }];
  }
  if (media instanceof telegram().Api.MessageMediaDocument) {
    if (media.video || media.round) return [{ type: "video" }];
    if (media.voice) return [{ type: "audio" }];
    return [{ type: "document" }];
  }
  if (
    media instanceof telegram().Api.MessageMediaGeo ||
    media instanceof telegram().Api.MessageMediaGeoLive
  ) {
    return [{ type: "location" }];
  }
  if (media instanceof telegram().Api.MessageMediaContact) {
    return [{ type: "contact" }];
  }
  return [];
}

function telegramUserMediaMimeType(message: Api.Message): string | undefined {
  const media = message.media;
  if (
    media instanceof telegram().Api.MessageMediaDocument &&
    media.document instanceof telegram().Api.Document
  ) {
    return media.document.mimeType;
  }
  return undefined;
}

function telegramUserMediaFileName(message: Api.Message): string | undefined {
  const media = message.media;
  if (
    !(media instanceof telegram().Api.MessageMediaDocument) ||
    !(media.document instanceof telegram().Api.Document)
  ) {
    return undefined;
  }
  const attr = media.document.attributes.find(
    (value): value is Api.DocumentAttributeFilename =>
      value instanceof telegram().Api.DocumentAttributeFilename,
  );
  return attr?.fileName;
}

function telegramUserMediaSizeBytes(message: Api.Message): number | undefined {
  const media = message.media;
  if (
    media instanceof telegram().Api.MessageMediaDocument &&
    media.document instanceof telegram().Api.Document
  ) {
    return numericTelegramSize(media.document.size);
  }
  if (
    media instanceof telegram().Api.MessageMediaPhoto &&
    media.photo instanceof telegram().Api.Photo
  ) {
    return maxTelegramPhotoSize(media.photo.sizes);
  }
  return undefined;
}

function maxTelegramPhotoSize(sizes: Api.TypePhotoSize[] | undefined): number | undefined {
  const knownSizes = (sizes ?? [])
    .flatMap((size) => {
      const progressiveSizes = valueProperty(size, "sizes");
      if (Array.isArray(progressiveSizes)) return progressiveSizes;
      return [valueProperty(size, "size"), valueProperty(size, "bytes")];
    })
    .map(numericTelegramSize)
    .filter((size): size is number => size !== undefined);

  return knownSizes.length > 0 ? Math.max(...knownSizes) : undefined;
}

function valueProperty(value: unknown, property: string): unknown {
  if (typeof value !== "object" || value === null || !(property in value)) return undefined;
  return (value as Record<string, unknown>)[property];
}

function numericTelegramSize(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  }
  if (typeof value === "bigint") {
    return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= 0n ? Number(value) : undefined;
  }
  if (typeof value === "string") {
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric >= 0 ? numeric : undefined;
  }
  if (value instanceof Uint8Array) {
    return value.byteLength;
  }
  if (typeof value === "object" && value !== null) {
    const numeric = Number(String(value));
    return Number.isFinite(numeric) && numeric >= 0 ? numeric : undefined;
  }
  return undefined;
}

function isTelegramError(err: unknown, errorMessage: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "errorMessage" in err &&
    (err as { errorMessage?: unknown }).errorMessage === errorMessage
  );
}

function safeErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null && "errorMessage" in err) {
    const value = (err as { errorMessage?: unknown }).errorMessage;
    if (typeof value === "string") return value;
  }
  return String(err);
}

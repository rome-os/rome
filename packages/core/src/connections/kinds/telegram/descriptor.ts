// Telegram connection integration. Channel contract: docs/architecture/channels.md.
//
// Telegram is a messaging client with a single `bot` grant (a pasted bot token). The
// transport core — the inbound `Message`, attachment extraction, send
// formatting — is `TelegramAdapter` (packages/core/src/connections/kinds/telegram/telegram.ts),
// wrapped here so the runtime's grant-epoch lifecycle and fault→grant-state
// mapping (registry.ts) drive it. The transport already speaks the channel's
// record, so inbound and send pass through without a projection. grammy owns
// transient reconnect internally (auto-retries dropped long-polls); only
// TERMINAL failures reach `fault`:
//   - auth failure (401 Unauthorized from getMe/getUpdates/sendMessage) →
//     CredentialRejected{ grant: "bot" } → runtime renews once, then degrades.
//   - any other terminal transport failure → Disconnected → runtime backs off
//     and rebuilds.

import { Effect } from "effect";
import { Bot, GrammyError } from "grammy";
import { z } from "zod";
import { messagingAdapter, type MessagingAdapter } from "../../messaging/adapter.js";
import type { ChatId } from "../../types.js";
import { TelegramAdapter, type CreateTelegramBot } from "./telegram.js";
import { CredentialRejected, Disconnected } from "../../errors.js";
import { promised } from "../../promised.js";
import { pasted } from "../../schemes.js";
import { askUntil } from "../../setup/ask-until.js";
import type { SetupFn } from "../../setup/types.js";
import type { ConnectionDescriptor, ProfileDisplay, ProfileRecord } from "../../types.js";
import { SESSION_RESET_ONLY_CHAT_RULES } from "@rome/api-types/chat-rules";

/**
 * True iff `err` is a Telegram "credential refused" — a grammy `GrammyError`
 * with `error_code` 401 ("Unauthorized") from getMe / getUpdates / sendMessage.
 * This is the ONLY signal that maps to grant state; every other
 * grammy/transport error is a `Disconnected`.
 */
export function isTelegramAuthError(err: unknown): boolean {
  return err instanceof GrammyError && err.error_code === 401;
}

/** The refused credential `error` tells of, or null when it tells of none. */
const refusalOf = (error: Error): CredentialRejected | null =>
  isTelegramAuthError(error) ? new CredentialRejected({ grant: "bot", cause: error }) : null;

// The `bot` grant's profile — the identity @BotFather reports for the token
// (getMe). Declared next to the material shape ({ token }); the parse OUTPUT is
// exactly what lands on the grant row as the opaque ProfileRecord, and the same
// schema re-runs on revive so a stored record that no longer matches fails loudly
// rather than rendering sparsely. Both fields optional: a token whose getMe
// identity was never captured stays sparse-but-valid.
export const telegramGrantProfileSchema = z
  .object({
    /** Numeric bot id, stringified (owner-side identity; not a display field). */
    botId: z.string().min(1).optional(),
    /** `@handle` from getMe — the bot's public identity. */
    botUsername: z.string().min(1).optional(),
  })
  .strict();
export type TelegramGrantProfile = z.infer<typeof telegramGrantProfileSchema>;

/** Pure display projection: the @handle reads as the bot's handle. `botId` is
 *  owner-side identity and never widens the display surface. */
export function toTelegramDisplay(profile: TelegramGrantProfile): ProfileDisplay {
  return Object.freeze({
    displayName: undefined,
    handle: profile.botUsername,
    email: undefined,
    avatarUrl: undefined,
  });
}

/** Revive a stored telegram profile: re-parse with the schema, then map through
 *  the pure display function (fail-closed on a record that no longer matches). */
export function reviveTelegramProfile(record: ProfileRecord): ProfileDisplay {
  return toTelegramDisplay(telegramGrantProfileSchema.parse(record));
}

/** The identity fields the telegram settings row carries (getMe output). Values
 *  are untrusted persisted JSON — typed `unknown` so a wrong-typed value reaches
 *  the strict parse instead of being coerced or dropped before it. */
export interface TelegramProfileSource {
  botId?: unknown;
  botUsername?: unknown;
}

/** Build the parsed grant profile from the settings row, or null when the row
 *  carries no identity to record (null / undefined / "" are the absent cases).
 *  Only a string or FINITE-number `botId` is stringified to the schema's string
 *  shape (getMe reports a number); every other present value flows through
 *  untouched so the strict parse rejects it — never coerced into a storable
 *  string like "[object Object]" (fail-closed). */
export function telegramProfileFromSettings(
  settings: TelegramProfileSource,
): TelegramGrantProfile | null {
  const raw: Record<string, unknown> = {};
  const { botId, botUsername } = settings;
  if (typeof botId === "number" && Number.isFinite(botId)) {
    raw.botId = String(botId);
  } else if (botId != null && botId !== "") {
    raw.botId = botId;
  }
  if (botUsername != null && botUsername !== "") raw.botUsername = botUsername;
  if (Object.keys(raw).length === 0) return null;
  return telegramGrantProfileSchema.parse(raw);
}

/**
 * The runtime deps the Telegram descriptor needs, threaded from index.ts at
 * registration time. `createBot` is the injectable transport factory (production
 * constructs a real grammy `Bot`; the fault-mapping tests inject a fake wired to
 * grammy's transformer seam — see `test/kit/fake-telegram.ts`). The setup
 * seams are injectable so tests drive the ceremony without the network.
 */
export interface TelegramDescriptorDeps {
  createBot?: CreateTelegramBot;
  /** Injectable identity probe for the setup: validates the pasted token
   *  AND returns the bot's getMe identity in one call. Production hits the
   *  Telegram Bot API (honoring the setup's abort signal); tests inject a fake.
   *  Throws (with a guardian-readable message) when the token is refused. */
  probeBotIdentity?: (
    token: string,
    signal?: AbortSignal,
  ) => Promise<{ botId: string; botUsername: string }>;
}

/** grammy's generated `Api` methods annotate their trailing `signal` param with
 *  the bundled `abort-controller` shim type, structurally the DOM `AbortSignal`
 *  but nominally distinct under tsc. Cast the runtime signal at the call
 *  boundary rather than dragging the shim type through the setup surface. */
type GrammySignal = NonNullable<Parameters<Bot["api"]["getUpdates"]>[1]>;

/** Default identity probe: validate the token via getMe and return the bot's id
 *  + `@handle` for the grant profile. The abort signal threads into the grammy
 *  call so a cancel interrupts the in-flight request. */
async function pingTelegramIdentity(
  createBot: CreateTelegramBot,
  token: string,
  signal?: AbortSignal,
): Promise<{ botId: string; botUsername: string }> {
  const me = await createBot(token).api.getMe(signal as GrammySignal | undefined);
  return { botId: String(me.id), botUsername: me.username ? `@${me.username}` : "" };
}

export function makeTelegramSetup(deps: {
  probeBotIdentity: (
    token: string,
    signal?: AbortSignal,
  ) => Promise<{ botId: string; botUsername: string }>;
}): SetupFn {
  return Effect.fnUntraced(function* (interact) {
    const { token, identity } = yield* askUntil(
      interact,
      {
        instructions: "Create a Telegram bot with @BotFather, then paste its token below.",
        steps: [
          {
            text: "Open Telegram and start a chat with @BotFather, the official bot for creating bots.",
          },
          {
            text: 'Send /newbot and follow the prompts to set a display name and a username (the username must end in "bot").',
          },
          { text: "BotFather replies with your bot token — copy it and paste it below." },
        ],
        links: [{ label: "Open @BotFather", url: "https://t.me/BotFather" }],
        fields: [{ name: "token", label: "Telegram bot token", secret: true }],
      },
      ({ token }) =>
        promised((signal) => deps.probeBotIdentity(token, signal)).pipe(
          Effect.map((identity) => ({ token, identity })),
        ),
    );

    const profile =
      telegramProfileFromSettings({ botId: identity.botId, botUsername: identity.botUsername }) ??
      undefined;
    return {
      credential: { material: { token }, expiresAt: "never" },
      profile,
      summary: {
        title: "Telegram connected",
        body: [
          `${identity.botUsername || "Your bot"} is live. Send it a private message, then approve your account in Settings → Connections or Activity.`,
        ],
      },
    };
  });
}

/**
 * Build the Telegram descriptor. `deps.createBot` is injectable so tests can
 * drive the grammy transport without hitting the network; the setup
 * seams default to the real getMe probe.
 */
export function makeTelegramDescriptor(deps: TelegramDescriptorDeps = {}): ConnectionDescriptor {
  const createBot: CreateTelegramBot = deps.createBot ?? ((token) => new Bot(token));
  const probeBotIdentity =
    deps.probeBotIdentity ?? ((token, signal) => pingTelegramIdentity(createBot, token, signal));
  const botScheme = pasted(makeTelegramSetup({ probeBotIdentity }));

  return {
    connectionKind: "telegram",
    label: "Telegram bot",
    needsRomeCloud: false,
    agentSummary:
      "A bot that people message, and Rome answers. It cannot read the guardian's own Telegram chats.",
    // Finished on the dashboard: its setup asks for the bot's token in a form.
    finishesOn: "web",
    reviveProfile: (record) => reviveTelegramProfile(record),
    accountIdOf: (record) => (typeof record.botId === "string" && record.botId) || null,
    grant: "bot",
    auth: botScheme,
  };
}

/** Telegram's messaging, on a bot. */
export function telegramMessaging(
  deps: Pick<TelegramDescriptorDeps, "createBot"> = {},
): MessagingAdapter {
  const createBot: CreateTelegramBot = deps.createBot ?? ((token) => new Bot(token));
  return messagingAdapter({
    whose: "rome",
    // Today's behaviour, stated: chats wake on every message the platform
    // delivers, and only the session reset is the guardian's to set.
    chatRules: SESSION_RESET_ONLY_CHAT_RULES,
    features: ["attachments", "directChats"],
    createClient(cred) {
      const token = cred.material as { token: string };
      const adapter = new TelegramAdapter({ botToken: token.token }, createBot);

      return {
        attachments: {
          save: (message) => promised(() => adapter.saveIncomingAttachments(message)),
        },
        // A Telegram private chat carries the user's own id as its chat
        // id, so the address is already the conversation.
        directChats: {
          find: (address) => Effect.succeed((address.trim() as ChatId) || null),
        },
        receive: (deliver) =>
          Effect.mapError(
            adapter.run(deliver),
            (error) => refusalOf(error) ?? new Disconnected(error),
          ),
        send: (chatId, msg) =>
          Effect.mapError(adapter.send(chatId, msg), (error) => refusalOf(error) ?? error),
      };
    },
  });
}

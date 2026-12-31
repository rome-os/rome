// Telegram connection integration. Channel contract: docs/architecture/channels.md.
//
// Telegram is a messaging client with a pasted bot token. The
// transport core — the inbound `Message`, attachment extraction, send
// formatting — is `TelegramAdapter` (packages/core/src/connections/kinds/telegram/telegram.ts),
// wrapped here so the runtime's grant-epoch lifecycle and fault→grant-state
// mapping (registry.ts) drive it. The transport already speaks the channel's
// record, so inbound and send pass through without a projection. grammy owns
// transient reconnect internally (auto-retries dropped long-polls); only
// TERMINAL failures reach `fault`:
//   - auth failure (401 Unauthorized from getMe/getUpdates/sendMessage) →
//     CredentialRejected → runtime renews once, then degrades.
//   - any other terminal transport failure → Disconnected → runtime backs off
//     and rebuilds.

import { Effect } from "effect";
import { Bot, GrammyError } from "grammy";
import { messagingAdapter, type MessagingAdapter } from "../../messaging/adapter.js";
import type { Service } from "../../service-adapter.js";
import type { ChatId } from "../../types.js";
import { TelegramAdapter, type CreateTelegramBot } from "./telegram.js";
import { CredentialRejected, Disconnected } from "../../errors.js";
import { promised } from "../../promised.js";
import { guardianOnly } from "../../schemes.js";
import { askUntil } from "../../setup/ask-until.js";
import type { SetupFn } from "../../setup/types.js";
import type { ProfileDisplay, ProfileRecord } from "../../types.js";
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
  isTelegramAuthError(error) ? new CredentialRejected({ cause: error }) : null;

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
 *  + `@handle` for the account. The abort signal threads into the grammy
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
  return Effect.fnUntraced(function* (person) {
    const { token, identity } = yield* askUntil(
      person,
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

    return {
      access: {
        credential: { material: { token }, expiresAt: "never" },
        account: {
          id: String(identity.botId),
          name: identity.botUsername,
          handle: identity.botUsername,
        },
      },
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
export function makeTelegramDescriptor(deps: TelegramDescriptorDeps = {}): Service {
  const createBot: CreateTelegramBot = deps.createBot ?? ((token) => new Bot(token));
  const probeBotIdentity =
    deps.probeBotIdentity ?? ((token, signal) => pingTelegramIdentity(createBot, token, signal));

  return {
    id: "telegram",
    name: "Telegram bot",
    needsRomeCloud: false,
    agentSummary:
      "A bot that people message, and Rome answers. It cannot read the guardian's own Telegram chats.",
    // Finished on the dashboard: its setup asks for the bot's token in a form.
    finishesOn: "web",
    signIn: makeTelegramSetup({ probeBotIdentity }),
    renew: guardianOnly,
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
    createClient({ credential: cred }) {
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

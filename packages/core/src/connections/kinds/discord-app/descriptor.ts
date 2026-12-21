// Rome's own Discord bot connection. Channel contract:
// docs/architecture/channels.md.

import type { Community } from "@rome/api-types/connection-kinds";
import { z } from "zod";
import type { ConnectionApiRequest } from "../../../apps/platform-requests.js";
import { createLogger } from "../../../logger.js";
import { CredentialRejected } from "../../errors.js";
import { headerOf } from "../../mailbox.js";
import type { SetupFn } from "../../setup/types.js";
import type { NeededSetting } from "../../status.js";
import type {
  Actor,
  AuthScheme,
  ConnectionDescriptor,
  Credential,
  ProfileDisplay,
  ProfileRecord,
  SecretRecord,
  Talker,
} from "../../types.js";
import {
  DISCORD_SIGNATURE_HEADER,
  DiscordAppAdapter,
  type DiscordAppAccountLink,
} from "./adapter.js";
import { type DiscordAppCloud, DiscordAppRefused, isDiscordAppCredentialError } from "./worker.js";

const log = createLogger("discord-app");

export const DISCORD_APP_KIND = "discord_app";

/** How often a connected bot asks the Worker where it is bound. */
export const SERVERS_REREAD_MS = 10 * 60_000;
/** The soonest a status read asks again, so a server added or removed shows
 *  within about the dashboard's refresh. */
export const SERVERS_RECHECK_MS = 30_000;
/** How long a status read waits for Discord to name the servers. */
export const SERVER_NAMES_TIMEOUT_MS = 5_000;

/** How long a start that could not learn the key waits before asking again,
 *  doubling up to the most. */
export const KEY_RETRY_MS = 5_000;
export const KEY_RETRY_MAX_MS = 5 * 60_000;

/** The setting a bot bound nowhere needs: in no server and taking no one's
 *  direct messages, it hears nothing until it is in a server. */
export const ADD_TO_SERVER: NeededSetting = {
  id: "discord-app.add-to-server",
  params: {},
  text: "Add Rome to a server you manage",
  // The link is made for the person who asks, on the dashboard's page.
  url: null,
};

/** The grant's profile: the bot, as the Worker names it. */
const discordAppGrantProfileSchema = z
  .object({
    botId: z.string().min(1),
    botUsername: z.string().min(1),
  })
  .strict();
type DiscordAppGrantProfile = z.infer<typeof discordAppGrantProfileSchema>;

/** The grant's material: the key the Worker signs this instance's deposits
 *  with, and the bot it answers as, kept beside it for the transport. */
interface DiscordAppMaterial extends SecretRecord {
  depositKey: string;
  botId: string;
  botUsername: string;
}

function materialOf(material: unknown): DiscordAppMaterial {
  const record = material as Partial<DiscordAppMaterial> | null;
  if (
    typeof record?.depositKey !== "string" ||
    !record.depositKey ||
    typeof record.botId !== "string"
  ) {
    throw new Error("The Discord grant is missing its key.");
  }
  return {
    depositKey: record.depositKey,
    botId: record.botId,
    botUsername:
      typeof record.botUsername === "string" && record.botUsername ? record.botUsername : "Rome",
  };
}

function toDiscordAppDisplay(profile: DiscordAppGrantProfile): ProfileDisplay {
  return Object.freeze({
    displayName: profile.botUsername,
    handle: undefined,
    email: undefined,
    avatarUrl: undefined,
  });
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface DiscordAppDescriptorDeps {
  cloud: DiscordAppCloud;
  /** The public address of this instance's relay mailbox, or null while Rome
   *  Cloud has not given one. Read on each connect. */
  depositUrl: () => Promise<string | null>;
  /** The name of the person a Discord account belongs to, for the card. */
  nameOf: (userId: string) => Promise<string | undefined>;
  /** Takes a Discord account a person connected in Settings → Team, and
   *  answers what to tell the account. */
  accountLinked?: (link: DiscordAppAccountLink) => Promise<string | null>;
}

/** Connect, with no form: the Worker starts depositing into this instance's
 *  mailbox. The card then offers Add server. */
export function makeDiscordAppSetup(deps: DiscordAppDescriptorDeps): SetupFn {
  return async (_interact, ctx) => {
    const depositUrl = await deps.depositUrl();
    if (!depositUrl)
      throw new Error("Rome can't receive Discord messages yet. Try again in a minute.");
    let connected: Awaited<ReturnType<DiscordAppCloud["connect"]>>;
    try {
      connected = await ctx.step("discord-app-connect", () =>
        deps.cloud.connect(depositUrl, ctx.signal),
      );
    } catch (error) {
      if (error instanceof DiscordAppRefused) throw new Error(error.message);
      throw error;
    }
    return {
      credential: {
        material: {
          depositKey: connected.depositKey,
          botId: connected.botId,
          botUsername: connected.botUsername,
        } satisfies DiscordAppMaterial,
        expiresAt: "never",
      },
      profile: discordAppGrantProfileSchema.parse({
        botId: connected.botId,
        botUsername: connected.botUsername,
      }),
      summary: {
        title: "Discord connected",
        body: ["Add Rome to a server you manage, then mention it there."],
      },
    };
  };
}

/** Access comes through the setup only. A refused token needs the setup again. */
function discordAppScheme(): AuthScheme {
  return {
    async obtain(): Promise<Credential> {
      throw new Error(
        "Rome's Discord bot is connected through its setup, not a headless obtain().",
      );
    },
    async renew() {
      return "needs-fix";
    },
  };
}

export function createDiscordAppDescriptor(deps: DiscordAppDescriptorDeps): ConnectionDescriptor {
  const scheme = discordAppScheme();
  scheme.setup = makeDiscordAppSetup(deps);
  return {
    connectionKind: DISCORD_APP_KIND,
    needsRomeCloud: true,
    label: "Discord",
    // Finished on the dashboard: the bot is of use only once it is in a server, and only the dashboard's page adds it to one.
    finishesOn: "web",
    // What the guardian can say once connected. Every example rests on
    // something Rome does today (wiring/connection-kinds.test.ts names it).
    intro: {
      examples: [
        {
          en: "@Rome or DM it in Discord: that's talking to Rome",
          "zh-CN": "在 Discord 里 @Rome 或私聊它，就是在和 Rome 说话",
        },
        {
          en: "Sum up what #general talked about today",
          "zh-CN": "总结一下 #general 今天聊了什么",
        },
      ],
    },
    reviveProfile: (record) => toDiscordAppDisplay(discordAppGrantProfileSchema.parse(record)),
    accountIdOf: (record: ProfileRecord) =>
      typeof record.botId === "string" && record.botId ? record.botId : null,
    link: "own_account",
    // It answers as the guardian's Concierge from the first message, like
    // Rome's Slack app (docs/adrs/channels-and-connectors-are-one-connection.md).
    startsWithConcierge: true,
    // An official app offers no chat rules: every chat runs at the defaults.
    chatRules: { offers: [] },
    grant: "bot",
    auth: scheme,
    // Every binding of this instance goes at the Worker, and the bot leaves
    // servers no other Rome uses.
    async onDisconnect(_grant, { signal }) {
      try {
        await deps.cloud.disconnect(signal);
      } catch (error) {
        throw new Error(`Discord's service did not let go of this Rome (${describe(error)})`);
      }
    },
    capabilities: {
      talker: {
        // Discord keeps every message of a chat, so a read finds the ones
        // that never mentioned the bot, which the Worker does not forward.
        reads: true,
        build(cred, kit): Talker {
          let { depositKey, botId, botUsername } = materialOf(cred.material);
          let adapter = makeAdapter();
          let unregister: (() => void) | null = null;
          let fault: ((err: CredentialRejected) => void) | null = null;
          // Whether the Worker binds the bot anywhere for this Rome: a server,
          // or a person's direct messages. Null until it has said, so an
          // unread answer needs nothing.
          let bound: boolean | null = null;
          // The servers it is bound to, as Discord names them now, else as
          // the Worker stored them, else by id.
          let servers: Community[] = [];
          let reads = 0;
          let lastRead = Number.NEGATIVE_INFINITY;
          let reading = false;
          let rereading: ReturnType<typeof setInterval> | null = null;

          function makeAdapter() {
            return new DiscordAppAdapter({
              botId,
              botUsername,
              depositKey,
              cloud: deps.cloud,
              ...(deps.accountLinked ? { accountLinked: deps.accountLinked } : {}),
            });
          }

          // Each start tells the Worker where this instance's mailbox is now.
          // The Worker keeps the key across connects, and makes a new one only
          // after it forgot this instance (a disconnect, or its daily check).
          // The newest key this grant was given is kept as the capability's
          // own state, and only as a cache: the Worker gives it again on the
          // next start, so a save that fails loses nothing. A failure to
          // reach the Worker keeps the newest key known, which still checks
          // what the mailbox holds.
          const use = (next: DiscordAppMaterial) => {
            if (next.depositKey === depositKey && next.botId === botId) return false;
            ({ depositKey, botId, botUsername } = next);
            adapter = makeAdapter();
            return true;
          };
          const useCached = async () => {
            const cached = await kit.privateState
              .load()
              .then((state) => (state ? materialOf(state) : null))
              .catch(() => null);
            if (cached) use(cached);
          };
          // Whether the Worker has said which key it signs with since start.
          let keyConfirmed = false;
          // Ended by stop: nothing asked after it lands.
          const life = new AbortController();
          const refresh = async () => {
            try {
              const depositUrl = await deps.depositUrl();
              if (life.signal.aborted) return;
              // With no mailbox address, the Worker deposits nothing.
              if (!depositUrl) {
                keyConfirmed = true;
                return;
              }
              const connected = await deps.cloud.connect(depositUrl, life.signal);
              if (life.signal.aborted) return;
              keyConfirmed = true;
              const next: DiscordAppMaterial = {
                depositKey: connected.depositKey,
                botId: connected.botId,
                botUsername: connected.botUsername,
              };
              if (!use(next)) return;
              void kit.privateState.save(next).catch((error: unknown) => {
                log.warn("could not keep the new Discord key; the next start asks again", {
                  error: describe(error),
                });
              });
            } catch (error) {
              if (life.signal.aborted) return;
              if (isDiscordAppCredentialError(error)) {
                fault?.(new CredentialRejected({ grant: "bot", cause: error }));
                return;
              }
              log.warn("discord connect on start failed; keeping the newest key known", {
                error: describe(error),
              });
            }
          };

          // Asked again while the Worker has not said which key it signs
          // with, so the requests the mailbox keeps meanwhile are read once it
          // does. Stopping ends it.
          let asking: ReturnType<typeof setTimeout> | null = null;
          const refreshUntilConfirmed = async (attempt = 0): Promise<void> => {
            if (life.signal.aborted) return;
            await refresh();
            if (keyConfirmed || life.signal.aborted) return;
            asking = setTimeout(
              () => void refreshUntilConfirmed(attempt + 1),
              Math.min(KEY_RETRY_MS * 2 ** attempt, KEY_RETRY_MAX_MS),
            );
            asking.unref?.();
          };

          // A failed read keeps the last answer, refused or not: the status
          // only reports, and sends and reads say when the grant is refused.
          const readBindings = async () => {
            if (reading) return;
            reading = true;
            lastRead = Date.now();
            const mine = ++reads;
            let read: Awaited<ReturnType<DiscordAppCloud["bindings"]>>["servers"];
            try {
              const bindings = await deps.cloud.bindings();
              bound = bindings.servers.length > 0 || bindings.users.length > 0;
              read = bindings.servers;
              // A name Discord gave before stands until it gives another.
              const known = new Map(servers.map((server) => [server.id, server.name]));
              servers = read.map((server) => ({
                id: server.serverId,
                name: known.get(server.serverId) || server.serverName || server.serverId,
              }));
            } catch (error) {
              log.warn("discord bindings read failed; keeping the last answer", {
                error: describe(error),
              });
              return;
            } finally {
              reading = false;
            }
            if (read.length === 0) return;
            // Names as Discord shows them now, after the status is settled, so
            // a slow answer never holds it back. Without them the servers keep
            // the names the Worker stored.
            const live = await deps.cloud
              .servers(AbortSignal.timeout(SERVER_NAMES_TIMEOUT_MS))
              .catch(() => []);
            // A newer read's answer stands.
            if (mine !== reads) return;
            const names = new Map(live.map((server) => [server.id, server.name]));
            servers = read.map((server) => ({
              id: server.serverId,
              name: names.get(server.serverId) || server.serverName || server.serverId,
            }));
          };

          return {
            // Every message comes through the mailbox, read here and
            // delivered by Connections (connections/mailbox.ts).
            start(_deliver, onFault): void {
              fault = onFault;
              // A frame is checked with the kept key once it is loaded. Until
              // the Worker has said which key it signs with, a frame signed
              // with another key may be signed with that one, so it stays in
              // the mailbox to come again, also after a start that could not
              // reach the Worker.
              const cached = useCached();
              unregister = kit.registerMailboxReader(async (request) => {
                await cached;
                // Whether the Worker had said the key the frame is checked with.
                const confirmed = keyConfirmed;
                const read = await adapter.read(
                  request.body ?? new Uint8Array(0),
                  headerOf(request.headers, DISCORD_SIGNATURE_HEADER) ?? "",
                );
                return read === "not_mine" && !confirmed ? "not_yet" : read;
              });
              void cached
                .then(() => refreshUntilConfirmed())
                .then(() => (life.signal.aborted ? undefined : readBindings()));
              rereading = setInterval(() => void readBindings(), SERVERS_REREAD_MS);
              rereading.unref?.();
            },
            stop() {
              life.abort();
              if (asking) clearTimeout(asking);
              asking = null;
              if (rereading) clearInterval(rereading);
              rereading = null;
              unregister?.();
              unregister = null;
            },
            // A bot bound nowhere hears nothing, so it needs adding to a
            // server before it is of use (docs/design/connections.md). Each
            // status read past the recheck asks again, so the last server
            // removed shows too.
            neededSettings(): NeededSetting[] {
              if (Date.now() - lastRead > SERVERS_RECHECK_MS) void readBindings();
              return bound === false ? [ADD_TO_SERVER] : [];
            },
            // While the Worker has not yet answered where the bot is bound,
            // as right after connecting or after the last server went, so
            // clients read again soon rather than wait a whole refresh.
            checking: () => reading,
            // Rome's bot is the same bot on every Rome, so the servers it is
            // in tell this connection apart, not the bot's name.
            communities: () => servers,
            // Shown while a message is being written, by the dashboard's rule
            // for its typing dots (core/connection-typing.ts).
            typing: { show: (chatId) => adapter.showTyping(chatId) },
            history: {
              async read(chatId, read) {
                try {
                  return await adapter.readHistory(chatId, read);
                } catch (error) {
                  if (isDiscordAppCredentialError(error)) {
                    throw new CredentialRejected({ grant: "bot", cause: error });
                  }
                  throw error;
                }
              },
            },
            reactions: {
              add: (chatId, messageId, emoji) => adapter.react(chatId, messageId, emoji),
              remove: (chatId, messageId, emoji) => adapter.unreact(chatId, messageId, emoji),
            },
            async send(chatId, message) {
              try {
                return await adapter.send(chatId, message);
              } catch (error) {
                if (isDiscordAppCredentialError(error)) {
                  throw new CredentialRejected({ grant: "bot", cause: error });
                }
                throw error;
              }
            },
          };
        },
      },
      // The `discord` CLI's REST calls (api/routes/discord-cli.ts), passed to
      // the Worker's proxy as they are.
      actor: {
        build(): Actor {
          return {
            operations: () => [
              {
                name: "discord.api.request",
                description: "Execute a Discord REST API request as Rome's Discord bot.",
                inputSchema: { type: "object" },
              },
            ],
            async invoke(call) {
              if (call.operation !== "discord.api.request") {
                throw new Error(`Unknown Discord operation "${call.operation}"`);
              }
              try {
                return await deps.cloud.api(call.input as ConnectionApiRequest);
              } catch (error) {
                if (isDiscordAppCredentialError(error)) {
                  throw new CredentialRejected({ grant: "bot", cause: error });
                }
                throw error;
              }
            },
          };
        },
      },
    },
  };
}

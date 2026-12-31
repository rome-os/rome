// Rome's own Discord bot connection. Channel contract:
// docs/architecture/channels.md.

import type { Community } from "@rome/api-types/connection-kinds";
import { Clock, Effect, Latch } from "effect";
import { z } from "zod";
import { createLogger } from "../../../logger.js";
import type { Listing } from "../../listing.js";
import { CredentialRejected, NotTakenBack } from "../../errors.js";
import { catchFailure } from "../../catch-failure.js";
import { promised } from "../../promised.js";
import { guardianOnly } from "../../schemes.js";
import { headerOf } from "../../mailbox.js";
import { type MessagingClient, messagingAdapter } from "../../messaging/adapter.js";
import { throughRomeCloud } from "../../setup/through-rome-cloud.js";
import type { SetupFn } from "../../setup/types.js";
import type { NeededSetting } from "../../status.js";
import type {
  ConnectionDescriptor,
  Credential,
  ProfileDisplay,
  ProfileRecord,
  SecretRecord,
} from "../../types.js";
import {
  DIRECT_MESSAGES_SPACE,
  DISCORD_SIGNATURE_HEADER,
  DiscordAppAdapter,
  type DiscordAppAccountLink,
} from "./adapter.js";
import { discordAppServiceAdapter } from "./api.js";
import { DiscordAppCredentialRefused } from "./errors.js";
import { DISCORD_WORKER_ORIGIN, type DiscordAppCloud } from "./worker.js";

const log = createLogger("discord-app");

export const DISCORD_APP_KIND = "discord_app";

/** How often a connected bot asks the Worker where it is bound. */
export const SERVERS_REREAD_MS = 10 * 60_000;
/** The soonest a status read asks again, so a server added or removed shows
 *  within about the dashboard's refresh. */
export const SERVERS_RECHECK_MS = 30_000;
/** How long a status read waits for Discord to name the servers. */
export const SERVER_NAMES_TIMEOUT_MS = 5_000;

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
  /** The clock its waits go by. Defaults to the system's. */
  clock?: Clock.Clock;
}

type Servers = Effect.Success<ReturnType<DiscordAppCloud["bindings"]>>["servers"];

/** The servers in `bindings` by the names in `named`, else as the Worker stored
 *  them, else by id. */
function namedServers(bindings: Servers, named: ReadonlyArray<Community>): Community[] {
  const names = new Map(named.map((server) => [server.id, server.name]));
  return bindings.map((server) => ({
    id: server.serverId,
    name: names.get(server.serverId) || server.serverName || server.serverId,
  }));
}

/** The names Discord shows now, or none when it does not say in time. */
const shownNames = (cloud: DiscordAppCloud) =>
  cloud.servers().pipe(
    Effect.timeout(SERVER_NAMES_TIMEOUT_MS),
    Effect.orElseSucceed((): Community[] => []),
  );

const refusedCredential = (cause: unknown) => new CredentialRejected({ grant: "bot", cause });

/** A call made with the grant: a refusal of this Rome's token is a refused
 *  credential. */
function withGrant<A, E>(effect: Effect.Effect<A, E>) {
  return Effect.mapError(effect, (error) =>
    error instanceof DiscordAppCredentialRefused ? refusedCredential(error) : error,
  );
}

/** Connect, with no form: the Worker starts depositing into this instance's
 *  mailbox. The card then offers Add server. */
export function makeDiscordAppSetup(deps: DiscordAppDescriptorDeps): SetupFn {
  return Effect.fnUntraced(function* (_interact, ctx) {
    const depositUrl = yield* promised(() => deps.depositUrl());
    if (!depositUrl)
      return yield* Effect.fail(
        new Error("Rome can't receive Discord messages yet. Try again in a minute."),
      );
    const connected = yield* ctx.step("discord-app-connect", deps.cloud.connect(depositUrl));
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
  });
}

export const DISCORD_APP_LISTING: Listing = {
  agentSummary:
    "Reads channels and sends messages as Rome's own bot, only in the servers and direct messages it is in.",
  needsRomeCloud: true,
  // The bot is of use only once it is in a server, and only the dashboard's page adds it to one.
  finishesOn: "web",
};

export function createDiscordAppDescriptor(deps: DiscordAppDescriptorDeps): ConnectionDescriptor {
  return {
    connectionKind: DISCORD_APP_KIND,
    romesOwnAccount: true,
    label: "Discord",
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
    address: DISCORD_WORKER_ORIGIN,
    serviceId: "discord",
    adapter: discordAppServiceAdapter(
      {
        requestAccess: throughRomeCloud(makeDiscordAppSetup(deps)),
        // Access comes through the setup only. A refused token needs the setup again.
        renewAccess: (_address, credential) => guardianOnly(credential),
        // Every binding of this instance goes at the Worker, and the bot leaves
        // servers no other Rome uses.
        revokeAccess: () =>
          deps.cloud.disconnect().pipe(
            Effect.mapError(
              (error) =>
                new NotTakenBack({
                  message: `Discord's service did not let go of this Rome (${error.message})`,
                }),
            ),
          ),
      },
      deps.cloud,
    ),
    capabilities: {
      messaging: messagingAdapter({
        features: ["spaces", "typing", "reactions", "history"],
        createClient(cred, kit) {
          let { depositKey, botId, botUsername } = materialOf(cred.material);
          let adapter = makeAdapter();
          let running = false;
          // Whether the Worker binds the bot anywhere for this Rome: a server,
          // or a person's direct messages. Null until it has said, so an
          // unread answer needs nothing.
          let bound: boolean | null = null;
          // The servers it is bound to, as Discord names them now, else as
          // the Worker stored them, else by id.
          let servers: Community[] = [];
          let lastRead = Number.NEGATIVE_INFINITY;
          // Whether where the bot is bound is asked for and not yet answered.
          let checking = false;
          /** Wakes the running connection to ask before its time. */
          const wake = Latch.makeUnsafe();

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
          const useCached = kit.privateState.load.pipe(
            Effect.map((state) => {
              const cached = state ? materialOf(state) : null;
              if (cached) use(cached);
            }),
            catchFailure(() => Effect.void),
          );
          // A refused token is told and the connection runs on: its mailbox
          // must be read until Connections, on hearing the fault, stops it.
          // The stop may come before `rejected` returns, and interrupts only
          // the read of the servers that would follow.
          const refresh = (rejected: Parameters<MessagingClient["receive"]>[1]) =>
            Effect.gen(function* () {
              const depositUrl = yield* Effect.promise(() => deps.depositUrl());
              if (!depositUrl) return;
              const { depositKey, botId, botUsername } = yield* deps.cloud.connect(depositUrl);
              const next: DiscordAppMaterial = { depositKey, botId, botUsername };
              if (!use(next)) return;
              yield* kit.privateState.save(next).pipe(
                catchFailure((error) =>
                  Effect.sync(() =>
                    log.warn("could not keep the new Discord key; the next start asks again", {
                      error: describe(error),
                    }),
                  ),
                ),
              );
            }).pipe(
              catchFailure((error) =>
                Effect.sync(() => {
                  if (error instanceof DiscordAppCredentialRefused) {
                    rejected(refusedCredential(error));
                    return;
                  }
                  log.warn("discord connect on start failed; keeping the newest key known", {
                    error: describe(error),
                  });
                }),
              ),
            );

          const readBindings = Effect.gen(function* () {
            checking = true;
            wake.closeUnsafe();
            lastRead = yield* Clock.currentTimeMillis;
            const bindings = yield* deps.cloud.bindings();
            bound = bindings.servers.length > 0 || bindings.users.length > 0;
            // A name Discord gave before stands until it gives another.
            servers = namedServers(bindings.servers, servers);
            return bindings.servers;
          }).pipe(Effect.ensuring(Effect.sync(() => (checking = false))));
          // A failed read keeps the last answer, refused or not: the status
          // only reports, and sends and reads say when the grant is refused.
          const readServers = Effect.gen(function* () {
            const read = yield* readBindings;
            if (read.length === 0) return;
            // Names as Discord shows them now, after the status is settled, so
            // a slow answer never holds it back. Without them the servers keep
            // the names the Worker stored.
            servers = namedServers(read, yield* shownNames(deps.cloud));
          }).pipe(
            catchFailure((error) =>
              Effect.sync(() =>
                log.warn("discord bindings read failed; keeping the last answer", {
                  error: describe(error),
                }),
              ),
            ),
          );
          // The whole connection while it runs: interrupting it lets the
          // mailbox go and ends the request in flight, its answer dropped.
          // One loop makes every read of the servers, so no two overlap.
          const connection = (rejected: Parameters<MessagingClient["receive"]>[1]) =>
            Effect.gen(function* () {
              yield* Effect.acquireRelease(
                Effect.sync(() => (running = true)),
                () => Effect.sync(() => (running = checking = false)),
              );
              // A frame read before the kept key is known would be checked with
              // an older one; the Worker's answer is not waited for.
              const cached = yield* Effect.cached(useCached);
              yield* kit.registerMailboxReader((request) =>
                Effect.map(cached, () =>
                  adapter.read(
                    request.body ?? new Uint8Array(0),
                    headerOf(request.headers, DISCORD_SIGNATURE_HEADER) ?? "",
                  ),
                ),
              );
              yield* cached;
              yield* refresh(rejected);
              return yield* readServers.pipe(
                Effect.andThen(Effect.timeoutOption(wake.await, SERVERS_REREAD_MS)),
                Effect.forever,
              );
            });

          return {
            // Every message comes through the mailbox, read here and
            // delivered by Connections (connections/mailbox.ts).
            receive: (_deliver, rejected) =>
              deps.clock
                ? Effect.provideService(connection(rejected), Clock.Clock, deps.clock)
                : connection(rejected),
            status: {
              // A bot bound nowhere hears nothing, so it needs adding to a
              // server before it is of use (docs/design/connections.md). Each
              // status read past the recheck asks again, so the last server
              // removed shows too.
              neededSettings(): NeededSetting[] {
                const now = deps.clock?.currentTimeMillisUnsafe() ?? Date.now();
                if (running && !checking && now - lastRead > SERVERS_RECHECK_MS) {
                  checking = true;
                  wake.openUnsafe();
                }
                return bound === false ? [ADD_TO_SERVER] : [];
              },
              // While the Worker has not yet answered where the bot is bound,
              // as right after connecting or after the last server went, so
              // clients read again soon rather than wait a whole refresh.
              checking: () => checking,
              // Rome's bot is the same bot on every Rome, so the servers it is
              // in tell this connection apart, not the bot's name.
              communities: () => servers,
            },
            spaces: {
              list: () =>
                withGrant(
                  Effect.gen(function* () {
                    const [bindings, named] = yield* Effect.all(
                      [deps.cloud.bindings(), shownNames(deps.cloud)],
                      { concurrency: 2 },
                    );
                    return [
                      ...namedServers(bindings.servers, named),
                      { id: DIRECT_MESSAGES_SPACE, name: "Direct messages" },
                    ];
                  }),
                ),
            },
            // Shown while a message is being written, by the dashboard's rule
            // for its typing dots (core/connection-typing.ts).
            typing: { show: (chatId) => adapter.showTyping(chatId) },
            // Discord keeps every message of a chat, so a read finds the ones
            // that never mentioned the bot, which the Worker does not forward.
            history: {
              read: (chatId, read) => withGrant(adapter.readHistory(chatId, read)),
            },
            reactions: {
              add: (chatId, messageId, emoji) => adapter.react(chatId, messageId, emoji),
              remove: (chatId, messageId, emoji) => adapter.unreact(chatId, messageId, emoji),
            },
            send: (chatId, message) => withGrant(adapter.send(chatId, message)),
          };
        },
      }),
    },
  };
}

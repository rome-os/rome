// Every kind of connection that boot registers, each over a stand-in for its
// platform. connections/connection-layer/accounts.test.ts signs in to all of them, so a
// new kind adds its case here. connections/upgrade.test.ts signs in to those an older
// version knew.

import { Effect } from "effect";
import type { ChatSettingsPort, ConnectionDescriptor, GrantCustody } from "../connections/types.js";
import type { ConnectionRegistry } from "../connections/registry.js";
import { CredentialRejected } from "../connections/errors.js";
import type { MessagingAdapter } from "../connections/messaging/adapter.js";
import { credentialFromBundle, grantProfileFromBundle } from "../connections/providers-import.js";
import { makeAgentsDescriptor, agentsMessaging } from "../connections/kinds/agents/descriptor.js";
import {
  type AgentMessagingClient,
  AgentMessagingError,
} from "../connections/kinds/agents/rome-cloud-agents.js";
import {
  createDiscordAppDescriptor,
  discordAppMessaging,
} from "../connections/kinds/discord-app/descriptor.js";
import type { DiscordAppCloud } from "../connections/kinds/discord-app/worker.js";
import {
  makeDiscordDescriptor,
  discordMessaging,
} from "../connections/kinds/discord/descriptor.js";
import {
  type EmailDescriptorDeps,
  emailMessaging,
  makeEmailDescriptor,
} from "../connections/kinds/email/descriptor.js";
import { createFeishuDescriptor, feishuMessaging } from "../connections/kinds/feishu/descriptor.js";
import type { LineApi } from "../connections/kinds/line/api.js";
import { createLineDescriptor, lineMessaging } from "../connections/kinds/line/descriptor.js";
import {
  createLinkedInDescriptor,
  linkedinMessaging,
} from "../connections/kinds/linkedin/descriptor.js";
import { fakeOpencli } from "../connections/kinds/linkedin/test-fakes.js";
import {
  makeSlackAppDescriptor,
  slackAppMessaging,
} from "../connections/kinds/slack-app/descriptor.js";
import { fakeSlackCloud } from "../connections/kinds/slack-app/test-fakes.js";
import {
  makeTelegramUserDescriptor,
  telegramUserMessaging,
} from "../connections/kinds/telegram-user/descriptor.js";
import {
  makeTelegramDescriptor,
  telegramMessaging,
} from "../connections/kinds/telegram/descriptor.js";
import {
  createWhatsAppDescriptor,
  whatsappMessaging,
} from "../connections/kinds/whatsapp/descriptor.js";
import { fakeWhatsApp, noSync } from "../connections/kinds/whatsapp/test-fakes.js";
import { makeOAuthProviderDescriptor } from "../connections/oauth/descriptor.js";
import {
  type OAuthProvider,
  ROME_CLOUD_REFRESHABLE_PROVIDERS,
} from "../connections/oauth/oauth-providers.js";
import type { OAuthTokenBundle } from "../connections/oauth/oauth-token-bundle.js";
import { NO_POSTED_EVENTS } from "./no-posted-events.js";

export type Who = "first" | "second";

/** The platform behind a kind, as a test sets it. */
export interface Platform {
  /** Who a sign-in signs in as. */
  who: Who;
  /** Whether it refuses the access Rome holds. */
  refuses: boolean;
  /** What Rome took back there, one line for each time. */
  readonly takenBack: string[];
}

/** What a person reads of an account in Settings, and what an agent reads, unless the
 *  header leaves the service out. */
interface Shown {
  settings: { displayName?: string; handle?: string; email?: string };
  agents?: string;
  /** The person refused Rome something at the sign-in, so Settings asks them to sign
   *  in again. */
  lacks?: true;
}

export interface AccountCase {
  kind: string;
  descriptor(
    platform: Platform,
    registry: Pick<ConnectionRegistry, "get" | "grantsOf">,
  ): ConnectionDescriptor;
  /** What a chat app is registered with beside its descriptor. Its client never
   *  starts here, so it has nothing to reach its platform with. */
  messaging?: MessagingAdapter;
  /** What the person fills in, by the name of the field. */
  fills?: Record<Who, Record<string, string>>;
  shown: Record<Who, Shown>;
  /** The account is Rome's own, so there is one. */
  one?: true;
  /** Rome takes no new account of it, and only fixes one it has. */
  fixOnly?: true;
  /** Rome renews the access by itself. Any other access is the person's to give
   *  again. */
  renews?: true;
  /** What Rome takes back at the platform when the first account is disconnected,
   *  and the second. */
  takesBack?: Partial<Record<Who, string>>;
}

const both = <T>(make: (who: Who) => T): Record<Who, T> => ({
  first: make("first"),
  second: make("second"),
});

const notAsked = (): never => {
  throw new Error("this platform is not asked in a sign-in");
};

/** The platform of a client that never starts. */
const UNREACHED = {} as never;

const custodies = new Map<GrantCustody, GrantCustody>();
/** The copies are files and the shell's sign-in, which have tests of their own. Kinds
 *  that share a custody share this one too. */
const withoutCopies = (custody: GrantCustody): GrantCustody => {
  const known = custodies.get(custody);
  if (known) return known;
  const made = { ...custody, sync: async () => {}, clear: async () => {} };
  custodies.set(custody, made);
  return made;
};

const oauthCase = (
  kind: OAuthProvider,
  shown: AccountCase["shown"],
  given: {
    account(who: Who): Record<string, string>;
    /** The rest of the provider's answer. */
    raw?(who: Who): OAuthTokenBundle["raw"];
    scope?(who: Who): string[];
    fills?: AccountCase["fills"];
  },
): AccountCase => {
  const renews = ROME_CLOUD_REFRESHABLE_PROVIDERS.has(kind);
  return {
    kind,
    descriptor(platform) {
      const bundle = (): OAuthTokenBundle => ({
        accessToken: `token-${platform.who}`,
        ...(renews ? { refreshToken: `refresh-${platform.who}` } : {}),
        ...(given.raw ? { raw: given.raw(platform.who) } : {}),
        ...(given.scope ? { scope: given.scope(platform.who) } : {}),
      });
      const credential = () => credentialFromBundle(bundle())!;
      const descriptor = makeOAuthProviderDescriptor(
        kind,
        {
          beginRedirect: async () => "https://cloud.example.com/start?state=state",
          redeem: async () => ({
            credential: credential(),
            profile: grantProfileFromBundle(kind, bundle(), given.account(platform.who)),
          }),
          ...(renews
            ? {
                refresh: async () => {
                  if (platform.refuses)
                    throw new CredentialRejected({ cause: new Error("revoked") });
                  return credential();
                },
              }
            : {}),
        },
        NO_POSTED_EVENTS,
      );
      const { custody } = descriptor;
      return { ...descriptor, custody: custody && withoutCopies(custody) };
    },
    ...(given.fills ? { fills: given.fills } : {}),
    ...(renews ? { renews } : {}),
    shown,
  };
};

/** A mailbox. The second person did not let Rome send. */
const mailbox = (kind: OAuthProvider, read: string[], send: string) =>
  oauthCase(
    kind,
    both((who) => ({
      settings: { displayName: who, email: `${who}@example.com` },
      agents: `${who}@example.com`,
      ...(who === "second" ? { lacks: true } : {}),
    })),
    {
      account: (who) => ({ subject: `id-${who}`, displayName: who, email: `${who}@example.com` }),
      scope: (who) => (who === "first" ? [...read, send] : read),
    },
  );

/** Both kinds reach GitHub's accounts, and Rome connects one account once. */
const github = (kind: OAuthProvider, name: (who: Who) => string) =>
  oauthCase(
    kind,
    both((who) => ({ settings: { handle: name(who) }, agents: name(who) })),
    { account: (who) => ({ subject: `id-${name(who)}`, login: name(who) }) },
  );

/** Two workspaces that share a name, each connected by another person. */
const notion = oauthCase(
  "notion",
  both((who) => ({
    settings: { displayName: "Owner", handle: "Acme", email: `${who}@example.com` },
    agents: `Acme (${who}@example.com)`,
  })),
  {
    account: (who) => ({
      subject: `bot-${who}`,
      login: "Acme",
      displayName: "Owner",
      email: `${who}@example.com`,
    }),
    raw: (who) => ({ workspace_id: `workspace-${who}`, owner: { user: { id: `user-${who}` } } }),
  },
);

const shopify = oauthCase(
  "shopify",
  both((who) => ({
    settings: { displayName: who, handle: `${who}.myshopify.com` },
    agents: `${who}.myshopify.com`,
  })),
  {
    account: (who) => ({
      subject: `${who}.myshopify.com`,
      login: `${who}.myshopify.com`,
      displayName: who,
    }),
    fills: both((who) => ({ shop: `${who}.myshopify.com` })),
  },
);

/** A bot whose token the person pastes. */
const bot = (
  kind: string,
  descriptor: AccountCase["descriptor"],
  messaging: MessagingAdapter,
): AccountCase => ({
  kind,
  descriptor,
  messaging,
  fills: both((who) => ({ token: `token-${who}` })),
  shown: both((who) => ({ settings: { handle: `${who}_bot` }, agents: `${who}_bot` })),
});
const botOn = (platform: Platform) => async () => ({
  botId: `id-${platform.who}`,
  botUsername: `${platform.who}_bot`,
});

const chatSettings = { observe: () => {}, get: notAsked } as unknown as ChatSettingsPort;

const telegramUser: AccountCase = {
  kind: "telegram_user",
  messaging: telegramUserMessaging(),
  descriptor: (platform) =>
    makeTelegramUserDescriptor({
      openLogin: () =>
        Effect.succeed({
          sendCode: () => Effect.succeed({ isCodeViaApp: true }),
          submitCode: () =>
            Effect.succeed({
              status: "connected" as const,
              account: {
                apiId: 1,
                apiHash: "hash",
                sessionString: `session-${platform.who}`,
                phoneNumber: "+15550000000",
                userId: `user-${platform.who}`,
                username: `@${platform.who}`,
                displayName: "Yu",
                connectedAt: "2026-07-12T00:00:00.000Z",
              },
            }),
          submitPassword: notAsked,
        }),
    }),
  fills: both(() => ({ apiId: "1", apiHash: "hash", phoneNumber: "15550000000", code: "12345" })),
  shown: both((who) => ({
    settings: { displayName: "Yu", handle: `@${who}` },
    agents: `@${who}`,
  })),
};

const phone = both((who) => (who === "first" ? "15550000001" : "15550000002"));

const whatsapp: AccountCase = {
  kind: "whatsapp",
  messaging: whatsappMessaging(UNREACHED),
  descriptor: (platform) => ({
    ...createWhatsAppDescriptor({
      syncSinkOf: () => noSync,
      makeQrDataUrl: async () => "data:image/png;base64,",
      openSocket: (...args) => {
        const { openSocket, sockets } = fakeWhatsApp({
          id: `${phone[platform.who]}@s.whatsapp.net`,
        });
        // The phone scans as soon as the code is up.
        setTimeout(() => sockets[0]?.emit("connection.update", { connection: "open" }));
        return openSocket(...args);
      },
    }),
  }),
  shown: both((who) => ({ settings: { handle: `+${phone[who]}` }, agents: `+${phone[who]}` })),
};

const feishu: AccountCase = {
  kind: "feishu",
  messaging: feishuMessaging(UNREACHED),
  descriptor: (platform) =>
    createFeishuDescriptor({
      chatSettings,
      listAgents: () => [],
      probeCredentials: () => Effect.void,
      fetchBotName: () => Effect.succeed(`${platform.who} bot`),
      registerAgentApp: notAsked,
    }),
  fills: both((who) => ({
    mode: "manual",
    domain: "feishu",
    appId: `cli_${who}`,
    appSecret: "secret",
  })),
  shown: both((who) => ({
    settings: { displayName: `${who} bot`, handle: `cli_${who}` },
    agents: `${who} bot (cli_${who})`,
  })),
};

const line: AccountCase = {
  kind: "line",
  messaging: lineMessaging(UNREACHED),
  descriptor: (platform) =>
    createLineDescriptor({
      webhookUrl: async () => "https://relay.example.com/line",
      apiOf: () =>
        ({
          botInfo: () =>
            Effect.succeed({
              userId: `U-${platform.who}`,
              basicId: `@${platform.who}`,
              displayName: "Shop",
            }),
          setWebhookEndpoint: () => Effect.void,
          webhookEndpoint: () => Effect.succeed(null),
        }) as unknown as LineApi,
    }),
  fills: both((who) => ({ channelId: who, channelSecret: "secret" })),
  shown: both((who) => ({
    settings: { displayName: "Shop", handle: `@${who}` },
    agents: `@${who}`,
  })),
};

const linkedin: AccountCase = {
  kind: "linkedin",
  messaging: linkedinMessaging(UNREACHED),
  descriptor(platform, registry) {
    const run = fakeOpencli(async () => ({
      code: 0,
      stdout: JSON.stringify(
        platform.refuses
          ? { logged_in: false }
          : {
              logged_in: true,
              public_id: platform.who,
              plain_id: `id-${platform.who}`,
              name: "Yu",
            },
      ),
      stderr: "",
    }));
    return createLinkedInDescriptor({
      grants: () => registry.grantsOf("linkedin"),
      syncSinkOf: notAsked,
      minIntervalMs: 1,
      maxIntervalMs: 1,
      browsers: {
        runOn: () => run,
        inFront: () =>
          Effect.succeed({
            run,
            openTab: async () => true,
            takeSignIn: Effect.succeed([]),
            giveSignIn: () => Effect.void,
            isOpen: () => true,
            closed: Effect.never,
          }),
        remove: () => Effect.sync(() => void platform.takenBack.push("its browser")),
        removeUnused: () => Effect.void,
      },
    });
  },
  shown: both((who) => ({ settings: { displayName: "Yu", handle: who }, agents: who })),
  renews: true,
  // The first account is signed in in Rome's own browser, which stays.
  takesBack: { second: "its browser" },
};

const slack: AccountCase = {
  kind: "slack_app",
  messaging: slackAppMessaging(UNREACHED),
  descriptor(platform) {
    let bound = 0;
    return makeSlackAppDescriptor({
      readBack: notAsked,
      api: {} as never,
      depositUrl: async () => "https://relay.example.com/slack",
      approval: { pollMs: 1, limitMs: 1_000 },
      cloud: fakeSlackCloud(
        () =>
          Effect.sync(() => [
            {
              teamId: `T-${platform.who}`,
              // Two workspaces may have one name.
              teamName: "Acme",
              botUserId: `U-${platform.who}`,
              installerUserId: "U-person",
              boundAt: ++bound,
            },
          ]),
        {
          connect: () => Effect.succeed({ depositKey: "key", workspaces: [] }),
          installUrl: () => Effect.succeed("https://cloud.example.com/slack"),
          release: (teamId) => Effect.sync(() => void platform.takenBack.push(teamId)),
        },
      ),
    });
  },
  shown: both((who) => ({
    settings: { displayName: "Rome (Acme)" },
    agents: `Acme (T-${who})`,
  })),
  takesBack: { first: "T-first", second: "T-second" },
};

const discordApp: AccountCase = {
  kind: "discord_app",
  messaging: discordAppMessaging(UNREACHED),
  descriptor: (platform) =>
    createDiscordAppDescriptor({
      depositUrl: async () => "https://relay.example.com/discord",
      nameOf: async () => undefined,
      cloud: {
        connect: () => Effect.succeed({ botId: "id", botUsername: "Rome", depositKey: "key" }),
        disconnect: () => Effect.sync(() => void platform.takenBack.push("the bot")),
      } as unknown as DiscordAppCloud,
    }),
  shown: both(() => ({ settings: { displayName: "Rome" }, agents: "Rome" })),
  one: true,
  takesBack: { first: "the bot" },
};

const email: AccountCase = {
  kind: "email",
  messaging: emailMessaging(UNREACHED),
  descriptor: () =>
    makeEmailDescriptor({
      provider: { provision: async () => ({ address: "rome@example.com", inboundSecret: "s" }) },
      settingsRepo: { get: async () => null, set: async () => {} },
    } as unknown as EmailDescriptorDeps),
  shown: both(() => ({
    settings: { handle: "rome@example.com", email: "rome@example.com" },
    agents: "rome@example.com",
  })),
  one: true,
};

const agents: AccountCase = {
  kind: "agents",
  messaging: agentsMessaging(UNREACHED),
  descriptor: (platform) =>
    makeAgentsDescriptor({
      agents: async () => {
        if (platform.refuses) throw new AgentMessagingError("refused", 401);
        return { self: { agentId: "id", name: "Rome" }, agents: [] };
      },
    } as unknown as AgentMessagingClient),
  shown: both(() => ({ settings: { handle: "Rome" } })),
  one: true,
  renews: true,
};

export const ACCOUNT_CASES: readonly AccountCase[] = [
  agents,
  {
    ...bot(
      "discord",
      (platform, registry) =>
        makeDiscordDescriptor({
          probeBotIdentity: botOn(platform),
          botOf: (id) => String(registry.get(id).profile.botId),
        }),
      discordMessaging({ chatSettings }),
    ),
    fixOnly: true,
  },
  discordApp,
  email,
  feishu,
  github("github", (who) => who),
  github("github_app", (who) => `app-${who}`),
  mailbox(
    "google",
    ["https://www.googleapis.com/auth/gmail.readonly"],
    "https://www.googleapis.com/auth/gmail.send",
  ),
  line,
  linkedin,
  mailbox("microsoft", ["User.Read", "Mail.Read"], "Mail.Send"),
  notion,
  shopify,
  slack,
  bot(
    "telegram",
    (platform) => makeTelegramDescriptor({ probeBotIdentity: botOn(platform) }),
    telegramMessaging(),
  ),
  telegramUser,
  whatsapp,
];

// Registers every built-in kind of connection at boot through `registerBuiltinConnections`.

import type { ConnectionApi } from "../apps/platform-requests.js";
import type { EmailAdapter } from "../connections/kinds/email/email.js";
import type { DrizzleDb } from "../db/index.js";
import type { SettingsRepository } from "../db/repositories/settings.js";
import type { WhatsAppSyncSink } from "../connections/kinds/whatsapp/whatsapp-sync.js";
import type { MailProvider } from "../connections/kinds/email/rome-cloud-mail.js";
import {
  OAUTH_PROVIDERS,
  ROME_CLOUD_REFRESHABLE_PROVIDERS,
  type OAuthProvider,
} from "../connections/oauth/oauth-providers.js";
import {
  createRomeCloudOAuthStartRedirect,
  redeemRomeCloudOAuthHandoff,
  refreshRomeCloudOAuthGrant,
} from "../connections/oauth/rome-cloud-oauth.js";
import { credentialFromBundle, grantProfileFromBundle } from "../connections/providers-import.js";
import type { ConnectionRegistry } from "../connections/index.js";
import type { Commands } from "../connections/command.js";
import { agentsMessaging, makeAgentsDescriptor } from "../connections/kinds/agents/descriptor.js";
import {
  discordMessaging,
  makeDiscordDescriptor,
} from "../connections/kinds/discord/descriptor.js";
import { emailMessaging, makeEmailDescriptor } from "../connections/kinds/email/descriptor.js";
import {
  makeTelegramDescriptor,
  telegramMessaging,
} from "../connections/kinds/telegram/descriptor.js";
import {
  makeTelegramUserDescriptor,
  telegramUserMessaging,
} from "../connections/kinds/telegram-user/descriptor.js";
import { makeOAuthProviderDescriptor, oauthKindOf } from "../connections/oauth/descriptor.js";
import { createRomeCloudAgentsClient } from "../connections/kinds/agents/rome-cloud-agents.js";
import type { PostedEvents } from "../connections/posted-events.js";
import {
  makeSlackAppDescriptor,
  type SlackAppDescriptorDeps,
  slackAppMessaging,
} from "../connections/kinds/slack-app/descriptor.js";
import {
  createWhatsAppDescriptor,
  whatsappMessaging,
} from "../connections/kinds/whatsapp/descriptor.js";
import type { ChatSettingsPort } from "../connections/types.js";

/**
 * The runtime dependencies the descriptor factories need, threaded from index.ts
 * where the repos/adapters exist (the registry itself is repo-free). Each field
 * mirrors exactly what the pre-cutover `new XAdapter(...)` construction passed.
 */
export interface BuiltinConnectionDeps {
  settingsRepo: SettingsRepository;
  chatSettings: ChatSettingsPort;
  whatsAppSyncSinkOf: (accountId: string) => WhatsAppSyncSink;
  /** The commands a Discord Connection's bot offers. */
  discordCommandsOf?: (connectionId: string) => Commands;
  /** Given the REST API of each bot the guardian brought, by its connection's id. */
  discordApis?: Map<string, ConnectionApi>;
  /** Rome Cloud mail client for the Email adapter. */
  mailProvider: MailProvider;
  /** Optional email dep mirrored from index.ts (whoami resolver). */
  emailOwnerEmailResolver?: () => Promise<string | undefined>;
  /** Keeps index.ts's system prompt "our own inbox address" ref pointed at the
   *  CURRENT email epoch (birth/relock/backoff rebuild). */
  onEmailAdapterBuilt?: (adapter: Pick<EmailAdapter, "getAddress">) => void;
  /** DB handle for the Rome Cloud-OAuth grant setups (github/slack/google):
   *  the begin-redirect (mints the PKCE attempt) and the return-leg redeem both
   *  read/write the `oauth_pending_attempts` table. */
  db: DrizzleDb;
  /** Rome's own Slack app: its Web API client, Rome Cloud, and how to drain a
   *  workspace's relay mailbox. Absent, the kind is not offered. */
  slackApp?: SlackAppDescriptorDeps;
  /** The relay side of the services that post their events to Rome. */
  postedEvents: PostedEvents;
  /** Rome Cloud's gateways, which pass on what the providers announce. */
  gatewayUrls: Partial<Record<OAuthProvider, string>>;
}

/**
 * Register every built-in connection descriptor on the registry. Boot-time only
 * (before `registry.load()`). The factories that need runtime deps get them from
 * `deps` (threaded from index.ts) — the registry stays repo-free.
 */
export function registerBuiltinConnections(
  registry: ConnectionRegistry,
  deps: BuiltinConnectionDeps,
): void {
  registry.register(makeTelegramDescriptor(), { messaging: telegramMessaging() });
  registry.register(
    makeDiscordDescriptor({
      botOf: (connectionId) => {
        const botId = registry.all().find(({ id }) => id === connectionId)?.profile.botId;
        return typeof botId === "string" && botId ? botId : undefined;
      },
    }),
    {
      messaging: discordMessaging({
        chatSettings: deps.chatSettings,
        apis: deps.discordApis,
        ...(deps.discordCommandsOf ? { commandsOf: deps.discordCommandsOf } : {}),
      }),
    },
  );
  registry.register(makeTelegramUserDescriptor(), { messaging: telegramUserMessaging() });
  if (deps.slackApp) {
    registry.register(makeSlackAppDescriptor(deps.slackApp), {
      messaging: slackAppMessaging(deps.slackApp),
    });
  }
  const email = {
    provider: deps.mailProvider,
    settingsRepo: deps.settingsRepo,
    ownerEmailResolver: deps.emailOwnerEmailResolver,
    onAdapterBuilt: deps.onEmailAdapterBuilt,
  };
  registry.register(makeEmailDescriptor(email), { messaging: emailMessaging(email) });
  // Messages with other agents in the Rome Cloud account (dots). Offered on
  // every instance; it does nothing until the guardian connects it.
  const agents = createRomeCloudAgentsClient();
  registry.register(makeAgentsDescriptor(agents), { messaging: agentsMessaging(agents) });
  const whatsapp = { syncSinkOf: deps.whatsAppSyncSinkOf };
  registry.register(createWhatsAppDescriptor(whatsapp), { messaging: whatsappMessaging(whatsapp) });
  // Rome Cloud-OAuth provider connection state (github/slack/
  // google/shopify; grant ledger only, no capabilities yet — Actors land in follow-ups).
  // The setup drives connect through the generic setup
  // surface: begin-redirect → guardian consents on the broker → the return leg
  // resumes the coroutine → redeem → terminal grant. Registration is NOT gated
  // on the connect-UI provider list (google is env-gated there), so an existing
  // grant still loads. A `reconnect` hint is
  // always sent — every setup run is an explicit re-authorization, so it forces
  // fresh consent (correct for a degraded grant; a no-op-shaped extra on first
  // connect, where consent is shown anyway). This subsumes the legacy
  // reconnect route.
  for (const provider of OAUTH_PROVIDERS) {
    registry.register(
      makeOAuthProviderDescriptor(
        provider,
        {
          beginRedirect: (opts) =>
            createRomeCloudOAuthStartRedirect(deps.db, provider, {
              ...opts,
              reconnect: true,
              intent: "connect",
            }),
          redeem: async (handoff, state) => {
            const redeemed = await redeemRomeCloudOAuthHandoff(deps.db, handoff, state);
            const credential = credentialFromBundle(redeemed.tokens);
            if (!credential) {
              throw new Error(
                "OAuth redemption produced no usable credential for the grant ledger.",
              );
            }
            const profile = grantProfileFromBundle(
              redeemed.provider,
              redeemed.tokens,
              redeemed.profile ?? {},
            );
            // Omit an empty profile so the grant records no `{}` identity outcome
            // (parity with the redeem route's sparse-profile handling).
            return { credential, profile: Object.keys(profile).length > 0 ? profile : undefined };
          },
          refresh: ROME_CLOUD_REFRESHABLE_PROVIDERS.has(provider)
            ? async (refreshToken) => {
                const credential = credentialFromBundle(
                  await refreshRomeCloudOAuthGrant(provider, refreshToken),
                );
                if (!credential) {
                  throw new Error("OAuth refresh produced no usable credential.");
                }
                return credential;
              }
            : undefined,
        },
        deps.postedEvents,
        deps.gatewayUrls[provider],
      ),
      { mailReader: oauthKindOf(provider).mailReader },
    );
  }
}

// Built-in connection integrations. `registerBuiltinConnections` is the boot-time entry point.

import type { EmailAdapter } from "../kinds/email/email.js";
import type { DrizzleDb } from "../../db/index.js";
import type { SettingsRepository } from "../../db/repositories/settings.js";
import type { WhatsAppSyncSink } from "../kinds/whatsapp/whatsapp-sync.js";
import type { MailProvider } from "../kinds/email/rome-cloud-mail.js";
import {
  GITHUB_PROVIDERS,
  OAUTH_PROVIDERS,
  ROME_CLOUD_REFRESHABLE_PROVIDERS,
  type OAuthProvider,
} from "../oauth/oauth-providers.js";
import {
  createRomeCloudOAuthStartRedirect,
  redeemRomeCloudOAuthHandoff,
  refreshRomeCloudOAuthGrant,
} from "../oauth/rome-cloud-oauth.js";
import { credentialFromBundle, grantProfileFromBundle } from "../providers-import.js";
import type { ConnectionRegistry } from "../registry.js";
import type { Commands } from "../command.js";
import { makeAgentsDescriptor } from "./agents.js";
import { makeDiscordDescriptor } from "../kinds/discord/descriptor.js";
import { makeEmailDescriptor } from "../kinds/email/descriptor.js";
import { makeTelegramDescriptor } from "../kinds/telegram/descriptor.js";
import { makeTelegramUserDescriptor } from "../kinds/telegram-user/descriptor.js";
import { makeOAuthProviderDescriptor } from "./oauth-providers.js";
import { makeSlackAppDescriptor, type SlackAppDescriptorDeps } from "./slack-app.js";
import { createWhatsAppDescriptor } from "../kinds/whatsapp/descriptor.js";
import type { ChatSettingsPort } from "../types.js";

export { makeTelegramDescriptor, isTelegramAuthError } from "../kinds/telegram/descriptor.js";
export { makeDiscordDescriptor, isDiscordAuthError } from "../kinds/discord/descriptor.js";
export { makeTelegramUserDescriptor } from "../kinds/telegram-user/descriptor.js";
export { makeEmailDescriptor } from "../kinds/email/descriptor.js";
export { makeAgentsDescriptor } from "./agents.js";
export { createWhatsAppDescriptor } from "../kinds/whatsapp/descriptor.js";
export { makeOAuthProviderDescriptor, OAUTH_PROVIDER_GRANTS } from "./oauth-providers.js";
export { makeSlackAppDescriptor, SLACK_APP_KIND } from "./slack-app.js";

/**
 * The runtime dependencies the descriptor factories need, threaded from index.ts
 * where the repos/adapters exist (the registry itself is repo-free). Each field
 * mirrors exactly what the pre-cutover `new XAdapter(...)` construction passed.
 */
export interface BuiltinConnectionDeps {
  settingsRepo: SettingsRepository;
  chatSettings: ChatSettingsPort;
  whatsAppSyncSink: WhatsAppSyncSink;
  /** The commands a Discord Connection's bot offers. */
  discordCommandsOf?: (connectionId: string) => Commands;
  /** Rome Cloud mail client for the Email adapter. */
  mailProvider: MailProvider;
  /** Optional email dep mirrored from index.ts (whoami resolver). */
  emailOwnerEmailResolver?: () => Promise<string | undefined>;
  /** Keeps index.ts's system prompt "our own inbox address" ref pointed at the
   *  CURRENT email epoch (birth/relock/backoff rebuild). */
  onEmailAdapterBuilt?: (adapter: EmailAdapter) => void;
  /** DB handle for the Rome Cloud-OAuth grant setups (github/slack/google):
   *  the begin-redirect (mints the PKCE attempt) and the return-leg redeem both
   *  read/write the `oauth_pending_attempts` table. */
  db: DrizzleDb;
  /** Rome's own Slack app: its Web API client, Rome Cloud, and how to drain a
   *  workspace's relay mailbox. Absent, the kind is not offered. */
  slackApp?: SlackAppDescriptorDeps;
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
  registry.register(makeTelegramDescriptor());
  registry.register(
    makeDiscordDescriptor({
      chatSettings: deps.chatSettings,
      ...(deps.discordCommandsOf ? { commandsOf: deps.discordCommandsOf } : {}),
    }),
  );
  registry.register(makeTelegramUserDescriptor());
  if (deps.slackApp) registry.register(makeSlackAppDescriptor(deps.slackApp));
  registry.register(
    makeEmailDescriptor({
      provider: deps.mailProvider,
      settingsRepo: deps.settingsRepo,
      ownerEmailResolver: deps.emailOwnerEmailResolver,
      onAdapterBuilt: deps.onEmailAdapterBuilt,
    }),
  );
  // Messages with other agents in the Rome Cloud account (dots). Offered on
  // every instance; it does nothing until the guardian connects it.
  registry.register(makeAgentsDescriptor());
  registry.register(
    createWhatsAppDescriptor({
      syncSink: deps.whatsAppSyncSink,
    }),
  );
  // Rome Cloud-OAuth provider connection state (github/slack/
  // google/shopify; grant ledger only, no capabilities yet — Actors land in follow-ups).
  // The setup drives connect through the generic setup
  // surface: begin-redirect → guardian consents on the broker → the return leg
  // resumes the coroutine → redeem → terminal grant (which re-materializes the
  // tmpfs token file + gh/git shell auth via custody). Registration is NOT gated
  // on the connect-UI provider list (google is env-gated there), so an existing
  // grant still loads. A `reconnect` hint is
  // always sent — every setup run is an explicit re-authorization, so it forces
  // fresh consent (correct for a degraded grant; a no-op-shaped extra on first
  // connect, where consent is shown anyway). This subsumes the legacy
  // reconnect route.
  // Both GitHub connections give `gh`, `git` and the connector the same token
  // file, so connecting one while the other is connected is refused.
  const otherGithubConnected = (provider: OAuthProvider): string | null => {
    if (!GITHUB_PROVIDERS.has(provider)) return null;
    const other = provider === "github" ? "github_app" : "github";
    const connected = registry.find(other).some((connection) => connection.state() !== null);
    if (!connected) return null;
    return other === "github"
      ? "GitHub (whole account) is connected. Disconnect GitHub in Settings → Connections, then connect it by repository."
      : "GitHub (by repository) is connected. Disconnect GitHub in Settings → Connections, then connect it for the whole account.";
  };
  for (const provider of OAUTH_PROVIDERS) {
    registry.register(
      makeOAuthProviderDescriptor(provider, {
        blockedBy: () => otherGithubConnected(provider),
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
            throw new Error("OAuth redemption produced no usable credential for the grant ledger.");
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
      }),
    );
  }
}

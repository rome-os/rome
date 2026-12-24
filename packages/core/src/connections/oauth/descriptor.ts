// Rome Cloud-brokered OAuth provider connection state.
//
// Each provider is brokered by Rome Cloud OAuth: the guardian delegates access by
// clicking Connect, Rome Cloud runs the provider authorization, and the instance
// redeems a handoff for an OAuthTokenBundle. Grant is route-driven
// (`romeCloudOAuth` — see schemes.ts). Google, Shopify, Microsoft and Notion
// renew through Cloud.
//
// What one provider alone needs is in its own folder (`<provider>/kind.ts`).

import { Effect } from "effect";
import { githubKind } from "../github/kind.js";
import { gmailKind } from "../gmail/kind.js";
import { notionKind } from "../notion/kind.js";
import { outlookKind } from "../outlook/kind.js";
import { shopifyKind } from "../shopify/kind.js";
import type { SetupFn } from "../setup/types.js";
import type { OAuthKind } from "./oauth-kind.js";
import {
  clearGithubShellIntegrationForProvider,
  syncGithubShellIntegrationForProvider,
} from "./github-shell-integration.js";
import {
  connectCardLabel,
  GITHUB_PROVIDERS,
  OAUTH_PROVIDER_DESCRIPTORS,
  type OAuthProvider,
} from "./oauth-providers.js";
import {
  clearProviderTokenFile,
  githubTokenUsage,
  syncOtherGithubTokenFiles,
  syncProviderTokenFile,
} from "./provider-token-files.js";
import { romeCloudOAuth } from "../schemes.js";
import type { PostedEvents } from "../posted-events.js";
import { promised } from "../promised.js";
import type { ConnectionDescriptor, Credential, GrantCustody, ProfileRecord } from "../types.js";

/**
 * Custody for a Rome Cloud-OAuth provider: the tmpfs token files and
 * the `gh`/git shell auth, both for GitHub only. The account connected first is the
 * one `gh` and `git` use. The others each have a token file beside its. The connection store calls it after each
 * committed save, so the copies follow the authorized grant. The token files come
 * first, so their readers need not wait on gh, which can take seconds to log in. A
 * throw makes the store clear the copies; clear reads the token file before
 * removing it, to log gh out only of Rome's own token.
 */
function makeOAuthProviderCustody(provider: OAuthProvider): GrantCustody {
  return {
    async sync([{ material, profile }, ...others]) {
      if (!material) await clearGithubShellIntegrationForProvider(provider);
      await syncProviderTokenFile(provider, material ?? {});
      if (GITHUB_PROVIDERS.has(provider)) await syncOtherGithubTokenFiles(others);
      if (material) await syncGithubShellIntegrationForProvider(provider, material, profile);
    },
    async clear() {
      await clearGithubShellIntegrationForProvider(provider);
      await clearProviderTokenFile(provider);
      if (GITHUB_PROVIDERS.has(provider)) await syncOtherGithubTokenFiles([]);
    },
    ...(GITHUB_PROVIDERS.has(provider) ? { usage: githubTokenUsage } : {}),
  };
}

/** Both GitHub connections write the same copies. */
const GITHUB_CUSTODY = makeOAuthProviderCustody("github");

/** Every provider, each written in its own folder. The credential stays in Core,
 *  so approval-gated operations (mail sends, Notion trash and comments) and each
 *  service's call rules can't be bypassed. */
const OAUTH_KINDS: Record<OAuthProvider, OAuthKind> = {
  github: githubKind,
  github_app: githubKind,
  google: gmailKind,
  microsoft: outlookKind,
  notion: notionKind,
  shopify: shopifyKind,
};

export const oauthKindOf = (provider: OAuthProvider): OAuthKind => OAUTH_KINDS[provider];

/**
 * The db-bound halves of the Rome Cloud-OAuth setup, injected from the wire stage
 * (index.ts) so the descriptor module stays free of the DB handle.
 */
export interface OAuthProviderSetupDeps {
  /** Mint the PKCE attempt and return the broker authorize URL the guardian is
   *  handed off to. Its `state` query param is the return-leg correlation.
   *  `shop` names the store for Shopify, which authorizes per store. */
  beginRedirect: (opts?: { shop?: string }) => Promise<string>;
  /** Redeem the return-leg handoff into a proven credential + parsed grant
   *  profile. Throws when the bundle carries no usable credential (fail-closed:
   *  the setup fails and nothing is written). */
  redeem: (
    handoff: string,
    state: string,
  ) => Promise<{ credential: Credential; profile?: ProfileRecord }>;
  /** Exchange the grant's refresh token for a renewed credential through Rome
   *  Cloud. Lets an expiring grant (Shopify's hourly token) renew without the
   *  guardian; it throws when Rome Cloud can't refresh it. */
  refresh?: (refreshToken: string) => Promise<Credential>;
  /** Why this connection can't start now, or null when it can. Asked before
   *  the guardian is sent anywhere. */
  blockedBy?: () => string | null;
}

/**
 * The setup for a Rome Cloud-brokered OAuth provider. A linear
 * coroutine of the `redirect` mechanic:
 *   0. the kind's `asksFirst`, such as which Shopify store to connect,
 *   1. `beginRedirect` mints the PKCE attempt + authorize URL,
 *   2. `interact.redirect(url)` hands the guardian off to the broker and
 *      suspends until the return leg (the browser navigates fully away and back;
 *      the setup route resumes this coroutine, correlated by the `state` param),
 *   3. `ctx.step` redeems the handoff into a credential + profile (cancellable),
 *   4. return the terminal grant — the single durable write of credential +
 *      profile lands only once the redeem proves the grant, via the manager's
 *      `registry.giveGrant` (which re-materializes the tmpfs token file + gh/git
 *      shell auth through custody). Abandoning at any point writes nothing.
 *
 * OAuth providers are not channels, so the grant omits `connectedBy`.
 */
export function makeOAuthProviderSetup(
  provider: OAuthProvider,
  deps: OAuthProviderSetupDeps,
): SetupFn {
  return Effect.fnUntraced(function* (interact, ctx) {
    const label = connectCardLabel(provider);
    const blocked = deps.blockedBy?.();
    if (blocked) return yield* Effect.fail(new Error(blocked));
    const asked = yield* oauthKindOf(provider).asksFirst?.(interact) ?? Effect.succeed(undefined);
    const url = yield* promised(() => deps.beginRedirect(asked));
    const returned = yield* interact.redirect(url);

    // A denied consent (or any broker-reported error) fails the setup cleanly —
    // the guardian sees the reason and can retry from a fresh authorize.
    if (typeof returned.error === "string" && returned.error) {
      return yield* Effect.fail(
        new Error(
          returned.error === "access_denied"
            ? "Authorization was declined."
            : `Authorization failed: ${returned.error}`,
        ),
      );
    }
    const handoff = typeof returned.handoff === "string" ? returned.handoff.trim() : "";
    const state = typeof returned.state === "string" ? returned.state.trim() : "";
    if (!handoff || !state) {
      return yield* Effect.fail(new Error("The authorization return was incomplete."));
    }

    interact.show({
      body: [`Finishing the connection to ${label}…`],
      progress: true,
    });
    const { complete } = oauthKindOf(provider);
    const { credential, profile } = yield* ctx.step(
      "oauth-redeem",
      Effect.gen(function* () {
        const redeemed = yield* promised(() => deps.redeem(handoff, state));
        if (!complete) return redeemed;
        const token = redeemed.credential.material.accessToken ?? "";
        return { ...redeemed, profile: yield* complete(redeemed.profile ?? {}, token) };
      }),
    );

    return {
      credential,
      profile,
      summary: {
        title: `${label} connected`,
        body: [`Your ${label} account is linked.`],
      },
    };
  });
}

/**
 * Build one Rome Cloud-OAuth grant. GitHub also keeps grant-state-driven
 * token-file and shell custody.
 *
 * `setupDeps` lets the setup reach the DB, from index.ts at boot.
 */
export function makeOAuthProviderDescriptor(
  provider: OAuthProvider,
  setupDeps: OAuthProviderSetupDeps,
  posted: PostedEvents,
  gatewayUrl?: string,
): ConnectionDescriptor {
  const { renew } = romeCloudOAuth({ refresh: setupDeps.refresh });
  const setup = makeOAuthProviderSetup(provider, setupDeps);
  const kind = oauthKindOf(provider);
  const { grant, profile, accountText, severalAccounts, accountIdOf, knowsAgain, oldCalls } = kind;
  const definition = OAUTH_PROVIDER_DESCRIPTORS[provider];
  return {
    connectionKind: provider,
    label: OAUTH_PROVIDER_DESCRIPTORS[provider].label,
    grant,
    reviveProfile: profile.revive,
    ...(accountText ? { accountText } : {}),
    ...(severalAccounts ? { severalAccounts } : {}),
    // The provider's own id for the signed-in identity: the user, or for
    // Shopify the store.
    accountIdOf:
      accountIdOf ?? ((record) => (typeof record.subject === "string" && record.subject) || null),
    ...(knowsAgain ? { knowsAgain } : {}),
    custody: GITHUB_PROVIDERS.has(provider) ? GITHUB_CUSTODY : makeOAuthProviderCustody(provider),
    // What the provider's own definition declares for once it is connected.
    ...(definition.autoFollow ? { autoFollow: definition.autoFollow } : {}),
    ...(definition.intro ? { intro: definition.intro } : {}),
    ...(definition.finishesOn ? { finishesOn: definition.finishesOn } : {}),
    ...(oldCalls ? { oldCalls } : {}),
    serviceId: kind.serviceId,
    adapter: kind.adapter(
      { requestAccess: setup, renewAccess: (_address, credential) => renew(credential) },
      posted,
      gatewayUrl,
    ),
    address: kind.address,
    capabilities: {},
  };
}

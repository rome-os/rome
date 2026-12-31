// Provider OAuth bundle-to-grant imports for the `/oauth/redeem` route.
//
// `credentialFromBundle` and `accessFromBundle` turn a provider's OAuth bundle into the
// grant's credential and account.

import { Effect } from "effect";
import { createLogger } from "../logger.js";
import { accountNotNamed } from "./errors.js";
import { accountOf, personIn, type SignedIn } from "./oauth/oauth-kind.js";
import { OAUTH_PROVIDER_DESCRIPTORS, type OAuthProvider } from "./oauth/oauth-providers.js";
import { normalizeScopes, type OAuthTokenBundle } from "./oauth/oauth-token-bundle.js";
import { oauthKindOf } from "./oauth/descriptor.js";
import type { ConnectionRegistry } from "./registry.js";
import type { Account, Credential, SecretRecord } from "./types.js";

const log = createLogger("providers-import");

/**
 * Flatten a provider's `OAuthTokenBundle` into its grant's `Credential`, or
 * `null` when the bundle carries no usable token (nothing to import — the
 * caller treats it as a no-op).
 *
 * Material shape per provider (flat `SecretRecord`, mirroring the grant table):
 * `{ accessToken, refreshToken?, expiresAt? }`, for every provider. The scopes
 * the bundle names stand beside it.
 *
 * Expiry: the credential's `expiresAt` mirrors the bundle's. GitHub tokens are
 * non-expiring, so an absent expiry becomes `"never"` and the
 * credential is renewed only once GitHub refused it. Shopify and Google tokens DO expire — the
 * expiry flows through, and `romeCloudOAuth.renew()` refreshes them through Rome
 * Cloud with the material's refresh token. A grant Rome Cloud can't refresh
 * (Google today) degrades once it expires, until the guardian reconnects.
 */
export function credentialFromBundle(bundle: OAuthTokenBundle): Credential | null {
  const accessToken = bundle.accessToken?.trim();
  if (!accessToken) return null;

  const material: SecretRecord = { accessToken };
  if (bundle.refreshToken) material.refreshToken = bundle.refreshToken;
  if (bundle.expiresAt) material.expiresAt = bundle.expiresAt;

  const scopes = normalizeScopes(bundle.scope);
  return {
    material,
    expiresAt: bundle.expiresAt ? new Date(bundle.expiresAt) : "never",
    // A bundle that names none does not say, which is not the same as none.
    ...(scopes.length > 0 && { scopes }),
  };
}

/**
 * What a sign-in through Rome Cloud gives: the credential in its bundle and the account
 * that `person`, the raw identity beside it, names. Null for a bundle with no usable
 * token. A value the provider's kind refuses throws, and so does a sign-in that names no
 * account, before anything is saved.
 */
export async function accessFromBundle(
  provider: OAuthProvider,
  bundle: OAuthTokenBundle,
  person: unknown,
  held: SignedIn["held"],
  signal?: AbortSignal,
): Promise<{ credential: Credential; account: Account } | null> {
  const credential = credentialFromBundle(bundle);
  if (!credential) return null;
  const { label } = OAUTH_PROVIDER_DESCRIPTORS[provider];
  const signedIn: SignedIn = { credential, person: personIn(person), answer: bundle.raw, held };
  const access = await Effect.runPromise(
    oauthKindOf(provider).accessOf?.(signedIn) ??
      Effect.succeed({ credential, account: accountOf(signedIn.person, label) }),
    { signal },
  );
  if (!access.account.id) throw accountNotNamed(label);
  return access;
}

/**
 * Grant the bundle on the provider's connection, making the connection on the
 * first redeem; later redeems fix the one that exists. Like every grant, a
 * redeem for an account other than the one the connection reaches is refused,
 * and so is an account another connection holds (`AccountAlreadyConnectedError`)
 * and a connection still disconnecting. A redeem that signs in to Rome never
 * disturbs a connection: one for another account, or one whose account is not named,
 * grants nothing and leaves the connection as it is.
 *
 * A no-op (returns `false`) when the bundle has no usable token, or when the
 * registry doesn't declare the provider's descriptor (a test wiring a subset of
 * connection kinds). Returns `true` when a credential was granted.
 *
 * `person` is the redeem side's non-secret identity as a RAW JSON object.
 */
export async function importProviderBundle(
  registry: ConnectionRegistry,
  provider: OAuthProvider,
  bundle: OAuthTokenBundle,
  person: unknown,
  opts: { signIn?: boolean } = {},
): Promise<boolean> {
  if (!registry.isRegistered(provider)) return false;
  let access: Awaited<ReturnType<typeof accessFromBundle>>;
  try {
    access = await accessFromBundle(provider, bundle, person, () => registry.grantsOf(provider));
  } catch (error) {
    if (!opts.signIn) throw error;
    // The person is signed in to Rome all the same.
    log.warn("a sign-in to Rome connected nothing", { provider, error });
    return true;
  }
  if (!access) return false;
  // A turn of the kind's mailbox like every other grant: refused while a
  // disconnect of the connection runs, a fresh connection once it is deleted.
  // A sign-in during that disconnect grants nothing and is not refused.
  await registry.giveGrant(
    provider,
    undefined,
    access.credential,
    access.account,
    opts.signIn ? { signIn: true } : {},
  );
  return true;
}

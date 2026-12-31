// Provider OAuth bundle-to-grant imports for the `/oauth/redeem` route.
//
// The bundle→(material, profile) mappers (`credentialFromBundle` /
// `grantProfileFromBundle`) turn a provider's OAuth bundle into the grant's
// material and profile shapes.

import { Effect } from "effect";
import type { OAuthProvider } from "./oauth/oauth-providers.js";
import { normalizeScopes, type OAuthTokenBundle } from "./oauth/oauth-token-bundle.js";
import { oauthKindOf } from "./oauth/descriptor.js";
import type { ConnectionRegistry } from "./registry.js";
import type { Credential, ProfileRecord, SecretRecord } from "./types.js";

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
 * What the grant records of the account: the raw identity Rome Cloud's redeem
 * hands over, read by the provider's own kind with the bundle's raw answer. The
 * redeem's `metadata` bag is dropped here and never reaches the ledger. A value
 * the kind refuses throws, and fails the grant before anything is saved.
 */
export function grantProfileFromBundle(
  provider: OAuthProvider,
  bundle: OAuthTokenBundle,
  account: unknown,
): ProfileRecord {
  return oauthKindOf(provider).profile.read(account, bundle.raw);
}

/**
 * Grant the bundle on the provider's connection, making the connection on the
 * first redeem; later redeems fix the one that exists. Like every grant, a
 * redeem for an account other than the one the connection reaches is refused,
 * and so is an account another connection holds (`AccountAlreadyConnectedError`)
 * and a connection still disconnecting. A redeem that signs in to Rome never
 * disturbs a connection: one for another account grants nothing and leaves the
 * connection as it is.
 *
 * A no-op (returns `false`) when the bundle has no usable token, or when the
 * registry doesn't declare the provider's descriptor (a test wiring a subset of
 * connection kinds). Returns `true` when a credential was granted.
 *
 * `account` is the redeem side's non-secret identity as a RAW JSON object.
 * When supplied (live grant), the connection kind parses it against its own schema
 * and the grant records the parsed profile
 * in the SAME write as the credential — a parse rejection throws before
 * anything is persisted. When omitted, no profile is written.
 */
export async function importProviderBundle(
  registry: ConnectionRegistry,
  provider: OAuthProvider,
  bundle: OAuthTokenBundle,
  account?: unknown,
  opts: { signIn?: boolean } = {},
): Promise<boolean> {
  if (!registry.isRegistered(provider)) return false;
  const credential = credentialFromBundle(bundle);
  if (!credential) return false;

  const { complete, grant } = oauthKindOf(provider);
  let profile =
    account !== undefined ? grantProfileFromBundle(provider, bundle, account) : undefined;
  if (profile && complete)
    profile = await Effect.runPromise(complete(profile, credential.material.accessToken ?? ""));
  // A turn of the kind's mailbox like every other grant: refused while a
  // disconnect of the connection runs, a fresh connection once it is deleted.
  // A sign-in during that disconnect grants nothing and is not refused.
  await registry.giveGrant(
    provider,
    undefined,
    grant,
    credential,
    profile,
    opts.signIn ? { signIn: true } : {},
  );
  return true;
}

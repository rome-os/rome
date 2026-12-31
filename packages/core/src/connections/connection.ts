// The connection's rules, as pure functions over its grant. Nothing here
// touches the store or a live capability. Vocabulary:
// docs/design/connections.md.

import { domainOf, domainOfGrant, platformOf } from "./platform.js";
import type { GrantAccount, GrantValue, PersistedCredential } from "./grant.js";
import type { ConnectionDescriptor, ConnectionId, Credential, ProfileRecord } from "./types.js";

/** Persist a live Credential's envelope. */
export function toPersisted(cred: Credential): PersistedCredential {
  const { material, expiresAt, scopes } = cred;
  return { material: { kind: "inline", record: material }, expiresAt, ...(scopes && { scopes }) };
}

/** The account `profile` names: the platform and the platform's own id for
 *  it, or undefined when the connection kind names none. `domain` is the
 *  Feishu app's domain, which `platformOf` reads. */
export function accountOf(
  descriptor: ConnectionDescriptor,
  profile: ProfileRecord,
  domain: string | undefined = domainOf(profile),
): GrantAccount | undefined {
  const accountId = descriptor.accountIdOf?.(profile);
  if (!accountId) return undefined;
  return { platform: platformOf(descriptor.connectionKind, domain), accountId };
}

/** The account `record` reaches: the stored one, or the one its profile names
 *  when none was stored, as for a grant the boot pass left without one. A
 *  Feishu grant from before profiles names its domain only in its material. */
export function reachedAccount(
  descriptor: ConnectionDescriptor,
  record: GrantValue,
): GrantAccount | undefined {
  if (record.account) return record.account;
  if (!record.profile) return undefined;
  return accountOf(descriptor, record.profile, domainOfGrant(record));
}

/** The grant a grant leaves: a fresh credential and the profile and
 *  account it names, replacing whatever the connection held. */
export function givenGrant(
  now: Date,
  cred: Credential,
  grantEpoch: string,
  profile?: ProfileRecord,
  account?: GrantAccount,
): GrantValue {
  return {
    state: "authorized",
    credential: toPersisted(cred),
    profile,
    account,
    grantedAt: now,
    grantEpoch,
  };
}

/** The grant a renewal leaves: the same grant on a renewed credential. A
 *  renewal that says nothing of the scopes leaves those the grant had. */
export function renewedGrant(current: GrantValue, cred: Credential, now: Date): GrantValue {
  return {
    ...current,
    state: "authorized",
    credential: toPersisted({ ...cred, scopes: cred.scopes ?? current.credential?.scopes }),
    lastRenewedAt: now,
    degraded: undefined,
  };
}

/** The grant a break leaves: the same grant, marked degraded with why. Its
 *  credential is kept, inert, until a fix replaces it. */
export function brokenGrant(current: GrantValue, reason: string, now: Date): GrantValue {
  return { ...current, state: "degraded", degraded: { at: now, reason } };
}

/** The grant a disconnect leaves until its operation is done: the same
 *  grant, kept with its credential so a restart can run the operation
 *  again. */
export function disconnectingGrant(current: GrantValue): GrantValue {
  return { ...current, state: "disconnecting" };
}

/** Whether two accounts are the same: the same platform and the platform's
 *  own id. */
export function sameAccount(a: GrantAccount, b: GrantAccount): boolean {
  return a.platform === b.platform && a.accountId === b.accountId;
}

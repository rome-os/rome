// The connection's rules, as pure functions over its grant. Nothing here
// touches the store or a live capability. Vocabulary:
// docs/design/connections.md.

import { createLogger } from "../logger.js";
import { domainOfGrant, platformOf } from "./platform.js";
import type { GrantAccount, GrantValue, PersistedCredential } from "./grant.js";
import type {
  Account,
  ConnectionDescriptor,
  ConnectionId,
  Credential,
  ProfileDisplay,
  ProfileRecord,
} from "./types.js";

const log = createLogger("connections");

/** Persist a live Credential's envelope. */
export function toPersisted(cred: Credential): PersistedCredential {
  const { material, expiresAt, scopes } = cred;
  return { material: { kind: "inline", record: material }, expiresAt, ...(scopes && { scopes }) };
}

/** The account `profile` names. A profile its kind no longer reads still gives
 *  the id, and shows as the kind. */
export function accountIn(descriptor: ConnectionDescriptor, profile: ProfileRecord): Account {
  const id = descriptor.accountIdOf?.(profile) ?? null;
  const label = descriptor.label ?? descriptor.connectionKind;
  let shown: ProfileDisplay | undefined;
  let text: string | undefined;
  try {
    text = descriptor.accountText?.(profile);
    shown = descriptor.reviveProfile?.(profile);
  } catch (error) {
    // Shown as far as it read.
    log.warn("an account's profile does not read", { kind: descriptor.connectionKind, error });
  }
  const name = text || (shown?.handle ?? shown?.email ?? shown?.displayName) || label;
  return { id, name, ...shown };
}

/** The account `record` reaches: the one it holds, or the one its account names
 *  where another connection holds that one. */
export function reachedAccount(
  connectionKind: string,
  record: GrantValue,
): GrantAccount | undefined {
  if (record.reaches) return record.reaches;
  const accountId = record.account?.id;
  if (!accountId) return undefined;
  return { platform: platformOf(connectionKind, domainOfGrant(record)), accountId };
}

/** The grant a grant leaves: a fresh credential and the profile and
 *  account it names, replacing whatever the connection held. */
export function givenGrant(
  now: Date,
  cred: Credential,
  grantEpoch: string,
  profile?: ProfileRecord,
  account?: Account,
  reaches?: GrantAccount,
): GrantValue {
  return {
    state: "authorized",
    credential: toPersisted(cred),
    profile,
    account,
    reaches,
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

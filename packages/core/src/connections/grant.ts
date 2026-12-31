// A connection's grant, as a value. Vocabulary: docs/design/connections.md.
//
// Invariants the store and tests hold:
//  1. Runtime never reads inside `material`, only the envelope (`expiresAt`, `scopes`, kind).
//  2. Rehydration needs code, never the guardian: a persisted credential and
//     its service give a live capability at boot.
//  3. A grant records outcomes only: no step or flow state, no scheme-specific
//     fields.
//  4. A grant has no guardian-facing identity of its own. Giving a grant mints
//     a new epoch; renewal retains that epoch. The capabilities' own state
//     belongs to the epoch.

import type { Account, GrantState, ProfileRecord, SecretRecord } from "./types.js";

/** The persisted form of a `Credential`: the secret record, verbatim, beside
 *  what the runtime reads of it. */
export interface PersistedCredential {
  material: { kind: "inline"; record: SecretRecord };
  expiresAt: Date | "never";
  scopes?: readonly string[];
}

/** The account a grant reaches, by its platform and the platform's own id for it. */
export interface GrantAccount {
  platform: string;
  accountId: string;
}

/** A grant's state as the store keeps it: the API's states, plus
 *  "disconnecting", which a restart resumes and the API shows as
 *  "unauthorized". */
export type StoredGrantState = GrantState | "disconnecting";

export interface GrantRecord {
  custody: string; // connectionId
  state: StoredGrantState;
  credential?: PersistedCredential; // present ⇔ state !== "unauthorized"
  /** @deprecated Where an earlier version kept the account, in the service's own
   *  form. Only older-grants.ts reads it. */
  profile?: ProfileRecord;
  /** The account the sign-in said, written in the same update as the credential
   *  and cleared with it. Every reader of an account reads this. */
  account?: Account;
  /** Nobody signs in to the account: it is Rome's own, as its mail address, or the
   *  service has no sign-in. So there is no second one. */
  noSignIn?: true;
  /** What keeps one account to one connection: at most one grant in any state
   *  but "unauthorized" reaches an account. Absent when the account has no id,
   *  and where another connection already reached it. */
  reaches?: GrantAccount;
  /** When the last grant filled this grant. Retained through `revoke()`. */
  grantedAt?: Date;
  /** Opaque identity of the authority that filled this grant. App access
   *  policies bind to it so giving the grant again cannot inherit an older policy. */
  grantEpoch?: string;
  lastRenewedAt?: Date;
  degraded?: { at: Date; reason: string };
}

/** A connection's grant as one value: everything the ledger keeps for it. A
 *  grant has no identity of its own, so every write replaces it whole.
 *  Vocabulary: docs/design/connections.md. */
export type GrantValue = Omit<GrantRecord, "custody">;

/** A grant as anything but the connection itself reads it: all but its credential. */
export interface GrantView extends Omit<GrantValue, "credential" | "profile"> {
  expiresAt?: Date | "never";
  /** The account it reaches, also where another connection holds that one. */
  reached?: GrantAccount;
  /** The platform's domain that the access is for, where one kind has two (`platformOf`). */
  domain?: string;
}

/** What a connection holds when no grant fills it. */
export const NO_GRANT: GrantValue = { state: "unauthorized" };

/** The value of `record`, or NO_GRANT when there is none. */
export function grantValueOf(record: GrantRecord | null): GrantValue {
  if (!record) return NO_GRANT;
  const { custody: _custody, ...value } = record;
  return value;
}

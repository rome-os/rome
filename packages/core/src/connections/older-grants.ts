// Grants an earlier version saved, brought to what this one reads. Each boot runs
// it before the registry loads, as a Rome that went back to an earlier version
// saves the older form again.
//
// TODO: delete this file once no supported upgrade starts from a version that
// kept only the profile of a grant's account (#4387).

import { createLogger } from "../logger.js";
import { accountIn } from "./connection.js";
import type { GrantValue } from "./grant.js";
import type { ConnectionsRepository } from "./repository.js";
import type { ConnectionRegistry } from "./registry.js";
import type { ConnectionDescriptor } from "./types.js";

const log = createLogger("connections");

/** The scopes an earlier version kept in the profile, on the credential they are
 *  of. The profile keeps its own, for a Rome that goes back. */
function withScopes(grant: GrantValue): GrantValue {
  const { credential, profile } = grant;
  if (!credential || credential.scopes || !Array.isArray(profile?.scopes)) return grant;
  const scopes = profile.scopes.filter((each): each is string => typeof each === "string");
  return { ...grant, credential: { ...credential, scopes } };
}

/** The domain an earlier version could keep in the profile alone. */
function withDomain(grant: GrantValue): GrantValue {
  const { credential, profile } = grant;
  const record = credential?.material.record;
  if (!record || record.domain || typeof profile?.domain !== "string") return grant;
  const material = { ...credential.material, record: { ...record, domain: profile.domain } };
  return { ...grant, credential: { ...credential, material } };
}

/** The account that the profile names, or none without one. An earlier version changes
 *  the profile and leaves the account as it was, so the profile stands over it. */
function withAccount(grant: GrantValue, descriptor: ConnectionDescriptor): GrantValue {
  const account = grant.profile && accountIn(descriptor, grant.profile);
  // As they are stored, where a field without a value is left out.
  return JSON.stringify(account) === JSON.stringify(grant.account) ? grant : { ...grant, account };
}

/** Saves each grant of the older form in today's. */
export async function convertOlderGrants(
  store: Pick<ConnectionsRepository, "all" | "update">,
  registry: Pick<ConnectionRegistry, "getDescriptor">,
): Promise<void> {
  for (const { id, connectionKind, grant } of await store.all()) {
    const descriptor = registry.getDescriptor(connectionKind);
    if (!descriptor) continue;
    const today = (older: GrantValue) => withAccount(withDomain(withScopes(older)), descriptor);
    if (today(grant) === grant) continue;
    try {
      await store.update(id, (current) => ({ ...current, grant: today(current.grant) }));
    } catch (error) {
      // One grant must not keep Rome from starting.
      log.warn("could not convert an older grant", { id, error });
    }
  }
}

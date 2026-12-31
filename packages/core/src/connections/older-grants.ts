// Grants an earlier version saved, brought to what this one reads. Each boot runs
// it before the registry loads, as a Rome that went back to an earlier version
// saves the older form again.
//
// TODO: delete this file once no supported upgrade starts from a version that
// kept the scopes in the grant's profile (#4387).

import { createLogger } from "../logger.js";
import type { GrantValue } from "./grant.js";
import type { ConnectionsRepository } from "./repository.js";

const log = createLogger("connections");

/** The scopes an earlier version kept in the profile, on the credential they are
 *  of. The profile keeps its own, for a Rome that goes back. */
function withScopes(grant: GrantValue): GrantValue {
  const { credential, profile } = grant;
  if (!credential || credential.scopes || !Array.isArray(profile?.scopes)) return grant;
  const scopes = profile.scopes.filter((each): each is string => typeof each === "string");
  return { ...grant, credential: { ...credential, scopes } };
}

/** Saves each grant of the older form in today's. */
export async function convertOlderGrants(
  store: Pick<ConnectionsRepository, "all" | "update">,
): Promise<void> {
  for (const { id, grant } of await store.all()) {
    if (withScopes(grant) === grant) continue;
    try {
      await store.update(id, (current) => ({ ...current, grant: withScopes(current.grant) }));
    } catch (error) {
      // One grant must not keep Rome from starting.
      log.warn("could not convert an older grant", { id, error });
    }
  }
}

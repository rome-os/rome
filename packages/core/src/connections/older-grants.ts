// Grants an earlier version saved, brought to what this one reads. Each boot runs
// it before the registry loads, as a Rome that went back to an earlier version
// saves the older form again.
//
// TODO: delete this file once no supported upgrade starts from a version that
// kept only the profile of a grant's account (#4387).

import { createLogger } from "../logger.js";
import { accountOfOlder } from "./older-profiles.js";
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

/** Services whose account is Rome's own, so nobody signs in to it. */
const ROMES_OWN = new Set(["email", "agents", "discord_app"]);

/** An earlier version read from the service that nobody signs in to it, and for one the person
 *  added from the profile. */
function withNoSignIn(grant: GrantValue, connectionKind: string): GrantValue {
  if (grant.noSignIn || grant.state === "unauthorized") return grant;
  const none = ROMES_OWN.has(connectionKind) || grant.profile?.open === true;
  return none ? { ...grant, noSignIn: true } : grant;
}

/** What an earlier version kept in the profile alone and the service reads from its
 *  credential: Feishu's domain, and the id by which Notion knows an account again. */
function withMaterial(grant: GrantValue): GrantValue {
  const { credential, profile } = grant;
  const record = credential?.material.record;
  if (!record || !profile) return grant;
  const { domain, workspaceId, userId } = profile;
  const lasting = workspaceId && userId ? `${workspaceId}:${userId}` : undefined;
  const missing = {
    ...(typeof domain === "string" && !record.domain && { domain }),
    ...(lasting && !record.lasting && { lasting }),
  };
  if (Object.keys(missing).length === 0) return grant;
  const material = { ...credential.material, record: { ...record, ...missing } };
  return { ...grant, credential: { ...credential, material } };
}

/** The account that the profile names. An earlier version changes the profile and
 *  leaves the account as it was, so the profile stands over it. */
function withAccount(
  grant: GrantValue,
  { connectionKind, label }: ConnectionDescriptor,
): GrantValue {
  if (!grant.profile) return grant;
  const account = accountOfOlder(connectionKind, grant.profile, label ?? connectionKind);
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
    const today = (older: GrantValue) =>
      withAccount(withNoSignIn(withMaterial(withScopes(older)), connectionKind), descriptor);
    if (today(grant) === grant) continue;
    try {
      await store.update(id, (current) => ({ ...current, grant: today(current.grant) }));
    } catch (error) {
      // One grant must not keep Rome from starting.
      log.warn("could not convert an older grant", { id, error });
    }
  }
}

import type { ChannelSummary } from "@rome-os/app-runtime";
import { accountTitle } from "@rome/api-types/connection-kinds";
import type { ConnectionRegistry } from "./registry.js";
import type { ConnectionDescriptor, ProfileDisplay } from "./types.js";

type Held = Pick<ConnectionRegistry, "all" | "grantOf" | "getDescriptor">;

/** The kind of a connection and what its grant's profile shows. Null for a
 *  connection Rome does not know; no profile where none can be read. */
async function shown(
  registry: Held,
  connectionId: string,
): Promise<{ descriptor: ConnectionDescriptor | null; profile?: ProfileDisplay } | null> {
  const connection = registry.all().find((c) => c.id === connectionId);
  if (!connection) return null;
  const descriptor = registry.getDescriptor(connection.connectionKind);
  const grant = await registry.grantOf(connection.id);
  if (!grant?.profile || !descriptor?.reviveProfile) return { descriptor };
  try {
    return { descriptor, profile: descriptor.reviveProfile(grant.profile) };
  } catch {
    return { descriptor };
  }
}

/** The name a mention of Rome's account behind a connection shows, from its
 *  grant's profile: the field its kind names (`mentionedBy`), the handle by
 *  default, without a leading `@`. Null for a connection Rome does not know or
 *  a profile without that field. */
export function ownAccountNames(registry: Held): (connectionId: string) => Promise<string | null> {
  return async (connectionId) => {
    const found = await shown(registry, connectionId);
    const profile = found?.profile;
    const name =
      found?.descriptor?.mentionedBy === "displayName" ? profile?.displayName : profile?.handle;
    return name?.trim().replace(/^@/, "") || null;
  };
}

/** What the Connections page calls the service and the account of a connection.
 *  Undefined for one Rome does not know or cannot read now. */
export function ownAccountsShown(
  registry: Held,
): (connectionId: string) => Promise<ChannelSummary["shownAs"]> {
  return async (connectionId) => {
    const found = await shown(registry, connectionId).catch(() => null);
    if (!found?.descriptor?.label) return undefined;
    const { displayName, handle, email } = found.profile ?? {};
    return {
      service: found.descriptor.label,
      account: accountTitle({ name: displayName ?? null, handle: handle ?? email ?? null }),
    };
  };
}

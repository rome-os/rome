import type { ChannelSummary } from "@rome-os/app-runtime";
import { accountTitle } from "@rome/api-types/connection-kinds";
import type { ConnectionRegistry } from "./registry.js";
import type { Connection, ConnectionDescriptor, ProfileDisplay } from "./types.js";

type Held = Pick<ConnectionRegistry, "all" | "grantOf" | "getDescriptor">;

/** A connection, its kind and what its grant's profile shows. Null for a
 *  connection Rome does not know; no profile where none can be read. */
async function shown(
  registry: Held,
  connectionId: string,
): Promise<{
  connection: Connection;
  descriptor: ConnectionDescriptor | null;
  profile?: ProfileDisplay;
} | null> {
  const connection = registry.all().find((c) => c.id === connectionId);
  if (!connection) return null;
  const descriptor = registry.getDescriptor(connection.connectionKind);
  const grant = await registry.grantOf(connection.id);
  if (!grant?.profile || !descriptor?.reviveProfile) return { connection, descriptor };
  try {
    return { connection, descriptor, profile: descriptor.reviveProfile(grant.profile) };
  } catch {
    return { connection, descriptor };
  }
}

/** The name a mention of Rome's account behind a connection shows, without a
 *  leading `@`: what its client says (`AccountStatus.mentionedAs`), else the
 *  handle of its grant's profile. Null for a connection that Rome does not know or
 *  that does not work now, and where neither names it. */
export function ownAccountNames(registry: Held): (connectionId: string) => Promise<string | null> {
  return async (connectionId) => {
    const found = await shown(registry, connectionId);
    if (!found?.connection.isUnlocked("chat")) return null;
    const { mentionedAs } = found.connection.accountStatus();
    const name = mentionedAs ? mentionedAs() : found.profile?.handle;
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

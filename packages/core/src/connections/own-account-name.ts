import type { ChannelSummary } from "@rome-os/app-runtime";
import { accountTitle } from "@rome/api-types/connection-kinds";
import type { ConnectionRegistry } from "./registry.js";

type Held = Pick<ConnectionRegistry, "all" | "getDescriptor">;

/** A connection and its kind, or null for one Rome does not know. */
function shown(registry: Held, connectionId: string) {
  const connection = registry.all().find((c) => c.id === connectionId);
  if (!connection) return null;
  return { connection, descriptor: registry.getDescriptor(connection.connectionKind) };
}

/** The name a mention of Rome's account behind a connection shows, without a
 *  leading `@`: what its client says (`AccountStatus.mentionedAs`), else the
 *  account's handle. Null for a connection that Rome does not know or that does
 *  not work now, and where neither names it. */
export function ownAccountNames(registry: Held): (connectionId: string) => Promise<string | null> {
  return async (connectionId) => {
    const connection = shown(registry, connectionId)?.connection;
    if (!connection?.isUnlocked("chat")) return null;
    const { mentionedAs } = connection.accountStatus();
    const name = mentionedAs ? mentionedAs() : connection.account?.handle;
    return name?.trim().replace(/^@/, "") || null;
  };
}

/** What the Connections page calls the service and the account of a connection.
 *  Undefined for one Rome does not know. */
export function ownAccountsShown(
  registry: Held,
): (connectionId: string) => Promise<ChannelSummary["shownAs"]> {
  return async (connectionId) => {
    const found = shown(registry, connectionId);
    if (!found?.descriptor?.label) return undefined;
    const { displayName, handle, email } = found.connection.account ?? {};
    return {
      service: found.descriptor.label,
      account: accountTitle({ name: displayName ?? null, handle: handle ?? email ?? null }),
    };
  };
}

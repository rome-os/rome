import type { ChannelSummary } from "@rome-os/app-runtime";
import { accountTitle } from "@rome/api-types/connection-kinds";
import type { ConnectionRegistry } from "./registry.js";

type Held = Pick<ConnectionRegistry, "all" | "getDescriptor">;

/** The kind of a connection and the account it reaches. Null for a connection
 *  Rome does not know. */
function shown(registry: Held, connectionId: string) {
  const connection = registry.all().find((c) => c.id === connectionId);
  if (!connection) return null;
  return {
    descriptor: registry.getDescriptor(connection.connectionKind),
    account: connection.account,
  };
}

/** The name a mention of Rome's account behind a connection shows: the
 *  field its kind names (`mentionedBy`), the handle by default, without a
 *  leading `@`. Null for a connection Rome does not know or an account without
 *  that field. */
export function ownAccountNames(registry: Held): (connectionId: string) => Promise<string | null> {
  return async (connectionId) => {
    const found = shown(registry, connectionId);
    const account = found?.account;
    const name =
      found?.descriptor?.mentionedBy === "displayName" ? account?.displayName : account?.handle;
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
    const { displayName, handle, email } = found.account ?? {};
    return {
      service: found.descriptor.label,
      account: accountTitle({ name: displayName ?? null, handle: handle ?? email ?? null }),
    };
  };
}

// Which kinds of connection take an agent, and as which kind of link. Vocabulary: docs/domains/chats.md#connected-account.

import type { AccountLink } from "@rome/api-types/account-agents";
import type { ConnectionRegistry } from "../../connections/index.js";

/** The kind of link an agent has to an account of `connectionKind`, or null
 *  when that kind takes no agent or is not registered. */
export type AccountLinkOf = (connectionKind: string) => AccountLink | null;

/** The kinds whose chats Rome gives no agent, though people talk there. */
const TAKES_NO_AGENT: ReadonlySet<string> = new Set(["agents", "email", "linkedin", "whatsapp"]);

/** The {@link AccountLinkOf} for the kinds in the registry, read on each call: an
 *  agent speaks as an account made for Rome, and on behalf of the person whose own
 *  it is. With no registry, no kind takes an agent. */
export function accountLinkOf(
  registry: Pick<ConnectionRegistry, "getDescriptor"> | undefined,
): AccountLinkOf {
  return (connectionKind) => {
    const whose = registry?.getDescriptor(connectionKind)?.capabilities.messaging?.whose;
    if (!whose || TAKES_NO_AGENT.has(connectionKind)) return null;
    return whose === "rome" ? "own_account" : "delegate";
  };
}

/** For a caller that never claims, releases or links a channel, such as the
 *  action worker, which reads only which kind a channel is. */
export const noAccountLinks: AccountLinkOf = () => null;

/** The kind of the connection Rome holds by `connectionId`, or null for none. */
export type ConnectionKindOf = (connectionId: string) => string | null;

/** The kind of each connection `registry` holds. */
export function connectionKindOf(
  registry: Pick<ConnectionRegistry, "all"> | undefined,
): ConnectionKindOf {
  return (connectionId) =>
    registry?.all().find((connection) => connection.id === connectionId)?.connectionKind ?? null;
}

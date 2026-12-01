import { type AccountLink, MAIN_AGENT_ID } from "@rome/api-types/account-agents";
import type { ThreadContext } from "@rome-os/app-runtime";
import type { ConnectionRegistry } from "../connections/registry.js";
import type { Connection } from "../connections/types.js";
import { WEBCHAT_CHANNEL } from "../webchat/dashboard-account.js";
import { CONCIERGE_AGENT_ID, isConciergeAgent } from "../webchat/privacy.js";

// The Concierge on one of Rome's connected accounts, such as Rome's Slack or
// Discord app. It is the same Concierge as on the dashboard, with the same
// instructions, tools and actions: only where its messages go differs. `say`
// sends to the platform, and a tool that needs a card says so in its answer,
// so the Concierge says it in words instead (docs/architecture/concierge.md).

/**
 * The agent that answers on an account of a kind of connection that takes
 * one: the Concierge, the guardian's, for one of Rome's own accounts of a kind
 * that asks for it, such as Rome's Slack app, and main for every other. Null
 * for a kind that takes no agent. The kind decides, and nobody picks.
 */
export function agentOfKind(link: AccountLink | null, startsWithConcierge: boolean): string | null {
  if (link === null) return null;
  return startsWithConcierge && link === "own_account" ? CONCIERGE_AGENT_ID : MAIN_AGENT_ID;
}

/** {@link agentOfKind} for each kind `registry` declares, read on each call. */
export function agentOfKindIn(
  registry: Pick<ConnectionRegistry, "getDescriptor"> | undefined,
): (kind: string) => string | null {
  return (kind) => {
    const descriptor = registry?.getDescriptor(kind);
    return agentOfKind(descriptor?.link ?? null, descriptor?.startsWithConcierge === true);
  };
}

/**
 * Whether a session of `agentName` is the Concierge in a chat on a
 * connection: any chat but the dashboard's.
 */
export function isConciergeOnConnection(
  agentName: string,
  thread: Pick<ThreadContext, "channel"> | undefined,
): boolean {
  return isConciergeAgent(agentName) && thread !== undefined && thread.channel !== WEBCHAT_CHANNEL;
}

/**
 * The longest text one message holds in a chat on a connection, as the
 * talker of the connection behind its channel declares it: undefined when
 * the talker takes any length, or when no live connection is behind the
 * channel.
 */
export function textLimitIn(
  connectionOf: (channel: string) => Pick<Connection, "withTalker"> | undefined,
): (chat: { channel: string }) => number | undefined {
  return (chat) => connectionOf(chat.channel)?.withTalker((talker) => talker.textLimit);
}

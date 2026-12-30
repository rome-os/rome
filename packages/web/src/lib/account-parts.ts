// What stands inside one account on its service's page, read from what
// `GET /api/connections` says today. The only place that names a service: the
// page draws these parts in one order for all of them.

import { canonicalAgent, MAIN_AGENT_ID, type AccountLink } from "@rome/api-types/account-agents";
import type { AccountReach, ChatLink } from "@rome/api-types/connection-kinds";
import type { Account, ApiConnection, Kind, Setting } from "@/lib/connections-api";
import { hasSpaces } from "@/lib/spaces";

export interface AccountParts {
  /** What the person still has to do at the service. */
  toDo: Setting[];
  reach: AccountReach | null;
  /** Whether the account is one people write to, which Rome listens in or not. */
  chats: boolean;
  /** Whether it is a Slack workspace, whose people can be let in together. */
  workspace: boolean;
  /** Who answers in the account, when it is not Rome's main agent. */
  agent: { id: string | null; link: AccountLink } | null;
  chatRules: boolean;
  /** Settings Rome cannot read, for the person to check. */
  toCheck: Setting[];
  chatLink: ChatLink | null;
}

export function accountParts(
  kind: Kind,
  account: Account,
  connection: ApiConnection | undefined,
): AccountParts {
  const { status } = account;
  const broken = status.state === "broken";
  return {
    toDo: status.state === "needs-setup" ? status.settings : [],
    reach: account.reach ?? null,
    // An account no agent answers in says so instead.
    chats: hasSpaces(connection) && connection?.agent !== null,
    workspace: !broken && kind.kind === "slack_app",
    agent: unusualAgent(connection),
    chatRules: (connection?.chatRules?.length ?? 0) > 0,
    // While something has to be done at the service, only that is asked for.
    toCheck: status.state === "working" ? (account.settingsToCheck ?? []) : [],
    chatLink: account.chatLink ?? null,
  };
}

/** Whether an account has anything to show but its name and its state. */
export function hasParts(parts: AccountParts): boolean {
  return Object.values(parts).some((part) => (Array.isArray(part) ? part.length > 0 : part));
}

function unusualAgent(connection: ApiConnection | undefined): AccountParts["agent"] {
  // A core that predates links omits `agent`.
  if (!connection?.link || connection.agent === undefined) return null;
  const id = connection.agent === null ? null : canonicalAgent(connection.agent);
  if (id === canonicalAgent(MAIN_AGENT_ID) || id === "core:concierge") return null;
  return { id, link: connection.link };
}

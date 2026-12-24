// What stands inside one account on its service's page, read from what
// `GET /api/connections` says today. The only place that names a service: the
// page draws these parts in one order for all of them.

import { canonicalAgent, MAIN_AGENT_ID, type AccountLink } from "@rome/api-types/account-agents";
import type { ChatLink } from "@rome/api-types/connection-kinds";
import { startPath } from "@rome/api-types/connection-kind-entries";
import type { Account, ApiConnection, Kind, Setting } from "@/lib/connections-api";
import { hasSpaces } from "@/lib/spaces";

/** The part of an account Rome reaches, where the person can limit it. */
export interface Reach {
  of: "repositories" | "pages";
  /** One for each owner that limits it alone, such as a GitHub organization.
   *  Empty while the service has not said. */
  parts: ReachPart[];
  /** Where it is changed: a page of the service, or by signing in again. Null
   *  while Rome Cloud does not name the page. */
  change: { url: string } | { start: string } | null;
}

export interface ReachPart {
  /** Named only when there are several. */
  owner: string | null;
  /** Everything, or the first few names and how many more. `more` is null when
   *  there are more but not counted, and `names` when the service named none. */
  chosen: "all" | { names: string[] | null; more: number | null };
}

export interface AccountParts {
  /** What the person still has to do at the service. */
  toDo: Setting[];
  reach: Reach | null;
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
    reach: broken ? null : reachOf(kind, account, connection),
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

function reachOf(kind: Kind, account: Account, connection: ApiConnection | undefined) {
  if (kind.kind === "github_app") return githubReach(connection);
  if (kind.kind === "notion") return notionReach(account, connection);
  return null;
}

function githubReach(connection: ApiConnection | undefined): Reach | null {
  const install = connection?.install;
  // With no installation the account's status says what to do instead.
  if (!install || install.installations === 0) return null;
  const accounts = install.accounts ?? [];
  if (!install.url && accounts.length === 0) return null;
  return {
    of: "repositories",
    parts: accounts.map(({ login, allRepositories, repositories, repositoryCount }) => ({
      owner: accounts.length > 1 ? login : null,
      chosen: allRepositories
        ? "all"
        : repositories?.length
          ? {
              names: repositories,
              more: (repositoryCount ?? repositories.length) - repositories.length,
            }
          : { names: null, more: null },
    })),
    change: install.url ? { url: install.url } : null,
  };
}

function notionReach(account: Account, connection: ApiConnection | undefined): Reach {
  const pages = connection?.notionPages;
  // Notion that lists no title but more pages has said nothing to show.
  const said = pages && (pages.titles.length > 0 || !pages.more);
  return {
    of: "pages",
    parts: said
      ? [
          {
            owner: null,
            chosen: {
              names: pages.titles,
              more: pages.more ? null : pages.count - pages.titles.length,
            },
          },
        ]
      : [],
    change: { start: startPath(account.id) },
  };
}

function unusualAgent(connection: ApiConnection | undefined): AccountParts["agent"] {
  // A core that predates links omits `agent`.
  if (!connection?.link || connection.agent === undefined) return null;
  const id = connection.agent === null ? null : canonicalAgent(connection.agent);
  if (id === canonicalAgent(MAIN_AGENT_ID) || id === "core:concierge") return null;
  return { id, link: connection.link };
}

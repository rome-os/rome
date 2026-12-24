// What each address under Settings → Connections opens: a service's page, or
// one account's. The page itself: components/connections/service-page.tsx.

import { KIND_EXCLUDES } from "@rome/api-types/connection-kind-entries";
import { accountParts, hasParts } from "@/lib/account-parts";
import type { Account, ApiConnection, Kind } from "@/lib/connections-api";

/** What a route opens: a kind, or one account of a kind with several. */
export interface ConnectionView {
  kind: Kind;
  account: Account | null;
}

/** Whether `account` opens a page of its own: only beside other accounts, whose
 *  service's page is then a list, and only when it has something to show there. */
export function accountHasPage(
  kind: Kind,
  account: Account,
  connections: readonly ApiConnection[],
): boolean {
  if (kind.accounts.length < 2) return false;
  return hasParts(accountParts(kind, account, connectionOf(account, connections)));
}

/** The connection behind an account; undefined for a service through Composio. */
export function connectionOf(
  account: Account,
  connections: readonly ApiConnection[],
): ApiConnection | undefined {
  return connections.find((entry) => entry.id === account.id);
}

/**
 * The view `route` names: a kind, an account by its id, or an older route
 * (a channel id, or a kind shown under another as one of its other ways),
 * which opens the kind that holds it. Null when nothing matches.
 */
export function resolveRoute(
  kinds: readonly Kind[],
  connections: readonly ApiConnection[],
  route: string,
): ConnectionView | null {
  const own = kinds.find((kind) => kind.kind === route);
  if (own) return { kind: own, account: null };
  const holding = kinds.find((kind) => (kind.otherWays ?? []).some((way) => way.kind === route));
  if (holding) return { kind: holding, account: null };
  // A kind left out because its other way is connected, as GitHub for the
  // whole account beside Rome's GitHub App.
  const instead = kinds.find((kind) => (KIND_EXCLUDES[route] ?? []).includes(kind.kind));
  if (instead) return { kind: instead, account: null };
  const id = connections.find((entry) => entry.channel === route)?.id ?? route;
  for (const kind of kinds) {
    const account = kind.accounts.find((entry) => entry.id === id);
    if (account) {
      return { kind, account: accountHasPage(kind, account, connections) ? account : null };
    }
  }
  return null;
}

/** The route a view opens at. */
export function viewRoute(view: ConnectionView): string {
  return view.account ? view.account.id : view.kind.kind;
}

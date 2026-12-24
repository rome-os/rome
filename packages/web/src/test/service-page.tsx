// Renders a service's page for the connections `GET /api/connections` would
// answer, with the kinds core builds from them.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { ServicePane } from "@/components/connections/service-page";
import { resolveRoute } from "@/lib/connection-routes";
import type { ApiConnection, GrantDisplay, Kind } from "@/lib/connections-api";
import { statusOfState } from "@/test/connection-state";
import { KIND_LABELS } from "@/test/kind-labels";
import { kindsOf } from "@/test/kinds";

/** One connection of `connectionKind`, working unless `state` says otherwise;
 *  the kind's placeholder where `state` is null. */
export function connectionOf(
  connectionKind: string,
  {
    account,
    grant = "bot",
    setup,
    state = "working",
    ...overrides
  }: Partial<ApiConnection> & {
    account?: ApiConnection["account"];
    grant?: string;
    /** The id of a setup still running on it. */
    setup?: string;
    display?: Record<string, GrantDisplay | null>;
  } = {},
): ApiConnection {
  return {
    id: state === null ? null : "conn-1",
    connectionKind,
    kindLabel: KIND_LABELS[connectionKind] ?? connectionKind,
    label: connectionKind,
    connectsThrough: "setup",
    state,
    status: statusOfState(state),
    grants: {
      [grant]: state === null ? "unauthorized" : state === "broken" ? "degraded" : "authorized",
    },
    display: { [grant]: null },
    capabilities: {
      chat: { state: "unsupported" },
      act: { state: "unsupported" },
      watch: { state: "unsupported" },
    },
    connect: null,
    setups: setup ? { [grant]: setup } : {},
    ...(account ? { account } : {}),
    ...overrides,
  };
}

/** How a platform names an account. */
export const named = (
  names: Partial<GrantDisplay>,
  grant = "bot",
): Record<string, GrantDisplay> => ({
  [grant]: { displayName: null, handle: null, email: null, avatarUrl: null, ...names },
});

/** Renders the page at `route`, a kind or an account's id. `show` draws it again
 *  with fresh connections, as a refresh does. */
export function renderService(
  route: string,
  connections: ApiConnection[],
  {
    edit = (kind: Kind) => kind,
    ...handlers
  }: Partial<
    Pick<
      Parameters<typeof ServicePane>[0],
      "onClose" | "onOpen" | "onOpenAccount" | "onRefresh" | "onFlash"
    >
  > & {
    /** Adds what core says of the kind beside its connections. */
    edit?: (kind: Kind) => Kind;
  } = {},
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const noop = () => {};
  const page = (shown: ApiConnection[]) => {
    const view = resolveRoute(kindsOf(shown).map(edit), shown, route);
    if (!view) throw new Error(`Nothing opens at ${route}.`);
    return (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ServicePane
            view={view}
            connections={shown}
            onClose={noop}
            onOpen={noop}
            onOpenAccount={noop}
            onRefresh={noop}
            onFlash={noop}
            {...handlers}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
  };
  const view = render(page(connections));
  return { ...view, show: (shown: ApiConnection[]) => view.rerender(page(shown)) };
}

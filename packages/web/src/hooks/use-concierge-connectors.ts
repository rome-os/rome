import type { QueryClient } from "@tanstack/react-query";
import type { ConciergeConnectorDto, ConciergeConnectorsResponse } from "@rome/api-types/concierge";
import { fetchJson } from "@/lib/fetch-json";

const CONCIERGE_CONNECTORS_QUERY_KEY = ["concierge-connectors"] as const;

/**
 * Reading the list asks every service whether it works, about a second when
 * nothing is cached on the server. A connect card that just connected reads
 * again (`refreshConciergeConnectors`).
 */
const CONCIERGE_CONNECTORS_STALE_MS = 60_000;

export const conciergeConnectorsQuery = {
  queryKey: CONCIERGE_CONNECTORS_QUERY_KEY,
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    fetchJson<ConciergeConnectorsResponse>("/api/concierge/connectors", { signal, fallback: "" }),
  staleTime: CONCIERGE_CONNECTORS_STALE_MS,
  refetchOnWindowFocus: false,
} as const;

export function refreshConciergeConnectors(client: QueryClient) {
  return client.invalidateQueries({ queryKey: CONCIERGE_CONNECTORS_QUERY_KEY });
}

/**
 * The entry a card for `service` is about, or undefined while the list is not
 * read or has none. With `origin`, only that provider's rows (Rome's own or
 * Composio's) count. Of several
 * accounts it is about the first that does not work, as the server picks it for
 * a card; the first once all work. With `connectionId`, it is that account.
 */
export function connectorOf(
  list: ConciergeConnectorsResponse | undefined,
  service: string,
  origin?: ConciergeConnectorDto["origin"],
  connectionId?: string | null,
): ConciergeConnectorDto | undefined {
  const rows =
    list?.connectors.filter(
      (entry) =>
        entry.service === service &&
        (!origin || entry.origin === origin) &&
        (!connectionId || entry.connectionId === connectionId),
    ) ?? [];
  const broken = rows.filter((entry) => entry.state !== "working");
  return broken.find((entry) => entry.origin === "connection") ?? broken[0] ?? rows[0];
}

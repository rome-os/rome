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
 * read or has none. A service can have several rows (accounts of one kind, or
 * Rome's own connection beside Composio's): the first that does not work, a Rome
 * one before others, as the server picks it for a card; the first row once all work.
 */
export function connectorOf(
  list: ConciergeConnectorsResponse | undefined,
  service: string,
): ConciergeConnectorDto | undefined {
  const rows = list?.connectors.filter((entry) => entry.service === service) ?? [];
  const broken = rows.filter((entry) => entry.state !== "working");
  return broken.find((entry) => entry.origin === "connection") ?? broken[0] ?? rows[0];
}

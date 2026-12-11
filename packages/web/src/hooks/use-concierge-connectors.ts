import { type QueryClient, useQuery } from "@tanstack/react-query";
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

/** The Concierge's connector list, one cached read shared by every caller. */
export function useConciergeConnectors() {
  return useQuery(conciergeConnectorsQuery);
}

export function refreshConciergeConnectors(client: QueryClient) {
  return client.invalidateQueries({ queryKey: CONCIERGE_CONNECTORS_QUERY_KEY });
}

/** `service`'s entry in the list, or undefined while the list is not read or has none. */
export function connectorOf(
  list: ConciergeConnectorsResponse | undefined,
  service: string,
): ConciergeConnectorDto | undefined {
  return list?.connectors.find((entry) => entry.service === service);
}

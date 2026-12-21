import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { fetchJson } from "@/lib/fetch-json";

const SETTINGS_QUERY_KEY = ["settings"] as const;

export type SettingsMap = Record<string, unknown>;

// Single source of truth for /api/settings. Multiple mount-time subscribers
// (AppGrid, ChatComponent, ChatComposer, AppsIndexPage) share one in-flight
// request and one cache, instead of each component fetching independently.
// With `enabled` false it only reads what the cache holds.
export function useSettings(enabled = true) {
  return useQuery<SettingsMap>({
    queryKey: SETTINGS_QUERY_KEY,
    enabled,
    staleTime: 60_000,
    queryFn: ({ signal }) => fetchJson<SettingsMap>("/api/settings", { signal, fallback: "" }),
  });
}

export function useInvalidateSettings() {
  const qc = useQueryClient();
  return useCallback(
    async ({
      cancelInFlight = false,
      exact = false,
    }: {
      cancelInFlight?: boolean;
      exact?: boolean;
    } = {}) => {
      const filters = { queryKey: SETTINGS_QUERY_KEY, exact };
      if (cancelInFlight) await qc.cancelQueries(filters);
      await qc.invalidateQueries(filters);
    },
    [qc],
  );
}

// Puts a saved patch into the shared cache at once, before the refetch that
// `useInvalidateSettings` starts answers.
export function usePatchSettings() {
  const qc = useQueryClient();
  return (patch: SettingsMap) =>
    qc.setQueryData<SettingsMap>(SETTINGS_QUERY_KEY, (prev) => ({ ...prev, ...patch }));
}

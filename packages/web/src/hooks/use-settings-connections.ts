import { useCallback, useRef, useState } from "react";
import {
  type QueryObserverResult,
  type RefetchOptions,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  connectionsRefreshInterval,
  fetchSettingsConnectionsView,
  type ConnectionsView,
} from "@/lib/connections-api";
import { useActiveLocale } from "@/hooks/use-active-locale";

export const SETTINGS_CONNECTIONS_QUERY_KEY = ["settings-connections"] as const;

/** A locale change uses a fresh query. Keep an open setup on the last view
 * until a read in the new language supplies its replacement. */
export function useLastConnectionsView(data: ConnectionsView | undefined) {
  const last = useRef<ConnectionsView | undefined>(undefined);
  if (data) last.current = data;
  return data ?? last.current;
}

export function useRefetchConnections(
  queryKey: readonly string[],
  refetch: (options?: RefetchOptions) => Promise<QueryObserverResult<ConnectionsView>>,
) {
  const queryClient = useQueryClient();
  return useCallback(async () => {
    // The locale can change during an account action, and a refetch can join its pending first read.
    await queryClient.cancelQueries({ queryKey });
    // The observer that began the action may have been replaced while the request was pending.
    const [, result] = await Promise.all([
      queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false }),
      refetch({ cancelRefetch: false }),
    ]);
    return result;
  }, [queryClient, queryKey, refetch]);
}

/**
 * The Connections tab's data: `/api/connections` (its kinds and their
 * connections), refreshed while the tab is open. The query cache keeps them, so coming back to the tab shows the last
 * lists at once and refreshes them in the background.
 *
 * `refresh()` reloads with the loading state, as the Retry after a failed
 * load does; `refresh(true)` keeps the lists on screen. Both resolve to the
 * fresh lists, or null when the read failed.
 */
export function useSettingsConnections(enabled: boolean) {
  const { t } = useTranslation("settings");
  const [refreshInterval] = useState(() => connectionsRefreshInterval());
  // Core writes each kind's `about` in the language the dashboard shows, so
  // the lists are read again when the guardian switches it.
  const language = useActiveLocale();
  const queryKey = [...SETTINGS_CONNECTIONS_QUERY_KEY, language];
  const query = useQuery({
    queryKey,
    queryFn: async (): Promise<ConnectionsView> => {
      try {
        return await fetchSettingsConnectionsView(language);
      } catch (err) {
        console.error("Failed to load connections data", err);
        throw err;
      }
    },
    enabled,
    staleTime: 0,
    refetchInterval: (query) => refreshInterval(query.state.data?.kinds),
    retry: false,
  });
  const view = useLastConnectionsView(query.data);

  const [reloading, setReloading] = useState(false);
  const refetch = useRefetchConnections(SETTINGS_CONNECTIONS_QUERY_KEY, query.refetch);
  const refresh = useCallback(
    async (backgroundRefresh = false): Promise<ConnectionsView | null> => {
      if (!backgroundRefresh) setReloading(true);
      try {
        const result = await refetch();
        return result.isSuccess ? result.data : null;
      } finally {
        if (!backgroundRefresh) setReloading(false);
      }
    },
    [refetch],
  );

  return {
    kinds: view?.kinds ?? [],
    connections: view?.connections ?? [],
    loading: (!view && query.isPending) || reloading,
    error: !view && query.error ? query.error.message || t("connections.loadFailedFallback") : null,
    refresh,
  };
}

import { useCallback, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  composioStatusOf,
  connectionsRefreshInterval,
  fetchConnectionsView,
  readerLanguageHeaders,
  type ConnectionsView,
} from "@/lib/connections-api";
import { useActiveLocale } from "@/hooks/use-active-locale";
import type { ComposioCliStatus } from "@/lib/provider-types";

interface SettingsConnections extends ConnectionsView {
  composio: ComposioCliStatus | null;
}

export const SETTINGS_CONNECTIONS_QUERY_KEY = ["settings-connections"] as const;

/**
 * The Connections tab's data: `/api/connections` (its kinds and their
 * connections) plus the Composio account status for More services, read together and refreshed while the tab is
 * open. The query cache keeps them, so coming back to the tab shows the last
 * lists at once and refreshes them in the background.
 *
 * `refresh()` reloads with the loading state, as the Retry after a failed
 * load does; `refresh(true)` keeps the lists on screen. Both resolve to the
 * fresh lists, or null when the read failed.
 */
export function useSettingsConnections(enabled: boolean) {
  const { t } = useTranslation("settings");
  const client = useQueryClient();
  const [refreshInterval] = useState(() => connectionsRefreshInterval());
  // Core writes each kind's `about` in the language the dashboard shows, so
  // the lists are read again when the guardian switches it.
  const language = useActiveLocale();
  const queryKey = [...SETTINGS_CONNECTIONS_QUERY_KEY, language];
  const query = useQuery({
    queryKey,
    queryFn: async (): Promise<SettingsConnections> => {
      try {
        const [view, composioRes] = await Promise.all([
          fetchConnectionsView(language),
          fetch("/api/integrations/composio/status", {
            cache: "no-store",
            headers: readerLanguageHeaders(language),
          }),
        ]);
        // A failed status read keeps the last status.
        let composio = client.getQueryData<SettingsConnections>(queryKey)?.composio ?? null;
        if (composioRes.ok) {
          composio = composioStatusOf(
            (await composioRes.json()) as Parameters<typeof composioStatusOf>[0],
          );
        }
        return { ...view, composio };
      } catch (err) {
        console.error("Failed to load connections data", err);
        throw err;
      }
    },
    enabled,
    staleTime: 0,
    placeholderData: (previous) => previous,
    refetchInterval: (query) => refreshInterval(query.state.data?.kinds),
    retry: false,
  });

  const [reloading, setReloading] = useState(false);
  const { refetch } = query;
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
    kinds: query.data?.kinds ?? [],
    connections: query.data?.connections ?? [],
    composio: query.data?.composio ?? null,
    loading: query.isPending || reloading,
    error: query.error ? query.error.message || t("connections.loadFailedFallback") : null,
    refresh,
  };
}

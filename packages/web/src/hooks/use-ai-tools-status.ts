import { isCancelledError, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import type { RomeCreditsView } from "@rome/api-types/rome-credits";
import { readRomeCredits } from "@/components/rome-credits-row";
import { fetchJson } from "@/lib/fetch-json";

/** Every read about the AI accounts sits under this key, so one reread covers them all. */
const AI_TOOLS_QUERY_KEY = ["ai-tools"] as const;
const STATUS_QUERY_KEY = [...AI_TOOLS_QUERY_KEY, "status"] as const;
const API_PROVIDERS_QUERY_KEY = [...AI_TOOLS_QUERY_KEY, "api-providers"] as const;
const ROME_CREDITS_QUERY_KEY = [...AI_TOOLS_QUERY_KEY, "rome-credits"] as const;
/** How often an open panel reads the accounts, the default provider and the credits again. */
export const AI_TOOLS_REFETCH_MS = 30 * 60 * 1000;

const PANEL_QUERY_OPTIONS = { retry: false, refetchOnWindowFocus: false } as const;

function fetchStatus<T>(signal: AbortSignal): Promise<T> {
  return fetchJson<T>("/api/ai-tools/status", { signal, fallback: "AI tools status failed" });
}

/** The AI accounts' status. The chat's AI tools card reads it just before it mounts the panel, which then takes that answer. */
export function useAiToolsStatus<T>() {
  return useQuery<T>({
    ...PANEL_QUERY_OPTIONS,
    queryKey: STATUS_QUERY_KEY,
    queryFn: ({ signal }) => fetchStatus<T>(signal),
    staleTime: 5_000,
    refetchInterval: AI_TOOLS_REFETCH_MS,
  });
}

/** The API providers to pick from, and the saved one with its environment. */
export function useApiProviders<T>() {
  return useQuery<T>({
    ...PANEL_QUERY_OPTIONS,
    queryKey: API_PROVIDERS_QUERY_KEY,
    queryFn: ({ signal }) =>
      fetchJson<T>("/api/ai-tools/anthropic-compatible-providers", {
        signal,
        fallback: "Failed to load API providers",
      }),
    staleTime: 0,
    // The environment can hold a key, so it goes with the panel.
    gcTime: 0,
  });
}

/** Puts a saved provider's answer into the list, so its environment is there before the list is read again. */
export function useKeepSavedApiProvider<C>() {
  const queryClient = useQueryClient();
  return useCallback(
    (configured: C | null) =>
      queryClient.setQueryData<{ configured?: C | null }>(API_PROVIDERS_QUERY_KEY, (list) =>
        list ? { ...list, configured } : list,
      ),
    [queryClient],
  );
}

/** The account's Rome credits. A failed read keeps the last known balance. */
export function useRomeCredits(enabled: boolean) {
  return useQuery<RomeCreditsView | null>({
    ...PANEL_QUERY_OPTIONS,
    queryKey: ROME_CREDITS_QUERY_KEY,
    queryFn: async () => {
      const credits = await readRomeCredits();
      if (credits === undefined) throw new Error("Failed to load Rome credits");
      return credits;
    },
    enabled,
    staleTime: 0,
    refetchInterval: AI_TOOLS_REFETCH_MS,
  });
}

/**
 * Reads everything about the AI accounts again, after a change to one. A read
 * already on its way may carry the state before the change, so it is dropped.
 * Resolves once the status on screen is read, with whether that read worked,
 * and never rejects. The other reads go on without the caller: the credits
 * wait on Rome Cloud.
 */
export function useRereadAiTools() {
  const queryClient = useQueryClient();
  return useCallback(async (): Promise<boolean> => {
    void queryClient.cancelQueries({ queryKey: AI_TOOLS_QUERY_KEY });
    void queryClient.invalidateQueries({
      predicate: ({ queryKey }) =>
        queryKey[0] === AI_TOOLS_QUERY_KEY[0] && queryKey[1] !== STATUS_QUERY_KEY[1],
    });
    try {
      await queryClient.invalidateQueries({ queryKey: STATUS_QUERY_KEY }, { throwOnError: true });
      return true;
    } catch (error) {
      // A later change dropped this read for its own.
      return isCancelledError(error);
    }
  }, [queryClient]);
}

/**
 * Asks the instance for the status, and keeps the answer for the panel. Throws
 * on a non-2xx answer, and when a change to an account drops the read.
 */
export function useReadAiToolsStatus() {
  const queryClient = useQueryClient();
  return useCallback(
    <T>(): Promise<T> =>
      queryClient.fetchQuery({
        queryKey: STATUS_QUERY_KEY,
        queryFn: ({ signal }) => fetchStatus<T>(signal),
        staleTime: 0,
      }),
    [queryClient],
  );
}

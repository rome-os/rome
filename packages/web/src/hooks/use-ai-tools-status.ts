import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";
import type { RomeCreditsView } from "@rome/api-types/rome-credits";
import { readRomeCredits } from "@/components/rome-credits-row";
import { fetchJson } from "@/lib/fetch-json";
import { AI_TOOLS_CHANGED_EVENT, SETTINGS_OPEN_EVENT } from "@/lib/settings-prerender";

/** Every read about the AI accounts sits under this key, so one reread covers them all. */
const AI_TOOLS_QUERY_KEY = ["ai-tools"] as const;
const STATUS_QUERY_KEY = [...AI_TOOLS_QUERY_KEY, "status"] as const;
const API_PROVIDERS_QUERY_KEY = [...AI_TOOLS_QUERY_KEY, "api-providers"] as const;
const ROME_CREDITS_QUERY_KEY = [...AI_TOOLS_QUERY_KEY, "rome-credits"] as const;
const REFETCH_MS = 30 * 60 * 1000;

const PANEL_QUERY_OPTIONS = { retry: false, refetchOnWindowFocus: false } as const;

function fetchStatus<T>(signal?: AbortSignal): Promise<T> {
  return fetchJson<T>("/api/ai-tools/status", { signal, fallback: "AI tools status failed" });
}

/** The AI accounts' status. The chat's AI tools card reads it just before it mounts the panel, which then takes that answer. */
export function useAiToolsStatus<T>() {
  return useQuery<T>({
    ...PANEL_QUERY_OPTIONS,
    queryKey: STATUS_QUERY_KEY,
    queryFn: ({ signal }) => fetchStatus<T>(signal),
    staleTime: 5_000,
    refetchInterval: REFETCH_MS,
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
    refetchInterval: REFETCH_MS,
  });
}

/**
 * Reads everything about the AI accounts again, after a change to one. A read
 * already on its way may carry the state before the change, so it is dropped.
 * Resolves once the reads on screen settle, and never rejects.
 */
export function useRereadAiTools() {
  const queryClient = useQueryClient();
  return useCallback(async () => {
    const filters = { queryKey: AI_TOOLS_QUERY_KEY };
    // Both calls take effect before the first await, so a panel that mounts meanwhile reads again too.
    const cancelled = queryClient.cancelQueries(filters);
    const reread = queryClient.invalidateQueries(filters);
    await Promise.all([cancelled, reread]);
  }, [queryClient]);
}

/** Reads the AI accounts again when the native app shows this page or changes an account. Mounted once, at the app root. */
export function useRereadAiToolsForNativeApp(): void {
  const reread = useRereadAiTools();
  useEffect(() => {
    const events = [SETTINGS_OPEN_EVENT, AI_TOOLS_CHANGED_EVENT];
    const run = () => void reread();
    for (const event of events) window.addEventListener(event, run);
    return () => {
      for (const event of events) window.removeEventListener(event, run);
    };
  }, [reread]);
}

/** Asks the instance for the status with a request of its own, and keeps the answer for the panel. Throws on a non-2xx answer. */
export function useReadAiToolsStatus() {
  const queryClient = useQueryClient();
  return useCallback(async <T>(): Promise<T> => {
    const status = await fetchStatus<T>();
    queryClient.setQueryData(STATUS_QUERY_KEY, status);
    return status;
  }, [queryClient]);
}

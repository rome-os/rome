import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";
import { fetchJson } from "@/lib/fetch-json";
import { AI_TOOLS_CHANGED_EVENT, SETTINGS_OPEN_EVENT } from "@/lib/settings-prerender";
import { DEFAULT_PROVIDER_QUERY_KEY } from "./use-default-provider";

const AI_TOOLS_STATUS_QUERY_KEY = ["ai-tools-status"] as const;

// How long one read of `/api/ai-tools/status` answers the next one that asks
// for a shared read. The chat's AI tools card probes the status, then mounts
// the panel, which reads it again on mount: within this window the panel takes
// the card's answer instead of a second request.
const SHARED_READ_MS = 5_000;

export type AiToolsStatusResponse = Record<string, unknown>;

function fetchStatus<T>(signal?: AbortSignal): Promise<T> {
  return fetchJson<T>("/api/ai-tools/status", { signal, fallback: "AI tools status failed" });
}

/**
 * Reads the AI tools status through the shared query cache, and throws on a
 * non-2xx answer. A `fresh` read always asks the instance with its own
 * request, as after a sign-in, so it never takes an older read still in
 * flight; its answer goes into the cache. A shared read takes a recent
 * answer, or joins a read in flight.
 */
export async function readAiToolsStatus<T = AiToolsStatusResponse>(
  queryClient: QueryClient,
  { fresh }: { fresh: boolean },
): Promise<T> {
  if (fresh) {
    const status = await fetchStatus<T>();
    queryClient.setQueryData(AI_TOOLS_STATUS_QUERY_KEY, status);
    return status;
  }
  return queryClient.fetchQuery({
    queryKey: AI_TOOLS_STATUS_QUERY_KEY,
    queryFn: ({ signal }) => fetchStatus<T>(signal),
    staleTime: SHARED_READ_MS,
  });
}

/**
 * Calls `run` when what this document read about the AI accounts may be old:
 * the native app shows a page it prepared earlier, or changed an account
 * itself. Returns the stop.
 */
export function onAiToolsMayHaveChanged(run: () => void, capture = false): () => void {
  const events = [SETTINGS_OPEN_EVENT, AI_TOOLS_CHANGED_EVENT];
  for (const event of events) window.addEventListener(event, run, capture);
  return () => {
    for (const event of events) window.removeEventListener(event, run, capture);
  };
}

/** Drops the cached AI account answers and the reads in flight when they may be old. Mounted once, at the app root. */
export function useDropOldAiToolsAnswers(): void {
  const queryClient = useQueryClient();
  useEffect(
    () =>
      // Capture runs before a mounted panel's own listener, which reads again. Both
      // calls take effect before they return, so that read never gets the old answer.
      onAiToolsMayHaveChanged(() => {
        for (const queryKey of [AI_TOOLS_STATUS_QUERY_KEY, DEFAULT_PROVIDER_QUERY_KEY]) {
          void queryClient.cancelQueries({ queryKey });
          void queryClient.invalidateQueries({ queryKey });
        }
      }, true),
    [queryClient],
  );
}

/** `readAiToolsStatus` bound to the dashboard's query client. */
export function useReadAiToolsStatus() {
  const queryClient = useQueryClient();
  return useCallback(
    <T = AiToolsStatusResponse>(options: { fresh: boolean }) =>
      readAiToolsStatus<T>(queryClient, options),
    [queryClient],
  );
}

/** Puts a status read another way (the Refresh button's POST) into the cache. */
export function usePatchAiToolsStatus() {
  const queryClient = useQueryClient();
  return useCallback(
    (patch: AiToolsStatusResponse) =>
      queryClient.setQueryData<AiToolsStatusResponse>(AI_TOOLS_STATUS_QUERY_KEY, (prev) => ({
        ...prev,
        ...patch,
      })),
    [queryClient],
  );
}

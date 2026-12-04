import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { fetchJson } from "@/lib/fetch-json";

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

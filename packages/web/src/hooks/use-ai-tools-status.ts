import { isCancelledError, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";
import { fetchJson } from "@/lib/fetch-json";
import { useInvalidateDefaultProvider } from "./use-default-provider";

const AI_TOOLS_STATUS_QUERY_KEY = ["ai-tools-status"] as const;
const statusRevisions = new WeakMap<QueryClient, number>();
const refreshRequests = new WeakMap<QueryClient, number>();

function supersedeStatusReads(queryClient: QueryClient) {
  statusRevisions.set(queryClient, (statusRevisions.get(queryClient) ?? 0) + 1);
  void queryClient.cancelQueries({ queryKey: AI_TOOLS_STATUS_QUERY_KEY });
}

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
    const revision = statusRevisions.get(queryClient);
    const status = await fetchStatus<T>();
    if (statusRevisions.get(queryClient) === revision) {
      queryClient.setQueryData(AI_TOOLS_STATUS_QUERY_KEY, status);
    }
    return status;
  }
  try {
    return await queryClient.fetchQuery({
      queryKey: AI_TOOLS_STATUS_QUERY_KEY,
      queryFn: ({ signal }) => fetchStatus<T>(signal),
      staleTime: SHARED_READ_MS,
    });
  } catch (error) {
    if (isCancelledError(error)) {
      // Manual Refresh can replace a shared read while another panel is waiting for it.
      const replacement = queryClient.getQueryState<T>(AI_TOOLS_STATUS_QUERY_KEY);
      if (replacement?.data !== undefined && !replacement.isInvalidated) {
        return replacement.data;
      }
    }
    throw error;
  }
}

export function useInvalidateAiToolsStatus() {
  const queryClient = useQueryClient();
  return useCallback(() => {
    supersedeStatusReads(queryClient);
    void queryClient.invalidateQueries({
      queryKey: AI_TOOLS_STATUS_QUERY_KEY,
      refetchType: "none",
    });
  }, [queryClient]);
}

export function useNativeAiToolsChanges() {
  const invalidateStatus = useInvalidateAiToolsStatus();
  const invalidateDefaultProvider = useInvalidateDefaultProvider();
  useEffect(() => {
    const invalidate = () => {
      invalidateStatus();
      void invalidateDefaultProvider({ cancelInFlight: true });
    };
    // Invalidate before a mounted General panel handles the same event.
    window.addEventListener("rome:ai-tools-changed", invalidate, true);
    return () => window.removeEventListener("rome:ai-tools-changed", invalidate, true);
  }, [invalidateDefaultProvider, invalidateStatus]);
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

export function useStartAiToolsStatusRefresh() {
  const queryClient = useQueryClient();
  return useCallback(() => {
    const request = (refreshRequests.get(queryClient) ?? 0) + 1;
    const revision = statusRevisions.get(queryClient);
    refreshRequests.set(queryClient, request);
    // A remounted panel can start another Refresh before the earlier request answers.
    return () =>
      refreshRequests.get(queryClient) === request && statusRevisions.get(queryClient) === revision;
  }, [queryClient]);
}

/** Puts a status read another way (the Refresh button's POST) into the cache. */
export function usePatchAiToolsStatus() {
  const queryClient = useQueryClient();
  return useCallback(
    (patch: AiToolsStatusResponse) => {
      supersedeStatusReads(queryClient);
      return queryClient.setQueryData<AiToolsStatusResponse>(AI_TOOLS_STATUS_QUERY_KEY, (prev) => ({
        ...prev,
        ...patch,
      }));
    },
    [queryClient],
  );
}

import { queryOptions } from "@tanstack/react-query";

/** The app's page that asks: the dashboard's (`embedded`) or the app alone (`full`). */
export type AppPageMode = "embedded" | "full";

/** One answer to an app's manifest request. A refusal is an answer, not an error. */
export interface AppManifestRead {
  ok: boolean;
  /** The JSON the server sent, or null when it sent none. */
  body: unknown;
}

/**
 * One read of an app's manifest, shared by AuthGate's public-app check and
 * the app's full page, so opening an app asks the server once. The answer
 * lasts while a page that asked is shown: it is dropped once none is
 * (`gcTime: 0`), so the next visit reads it again, and until then only a
 * `refetch` reads it again.
 */
export function appManifestReadQuery(appId: string, mode: AppPageMode, path: string) {
  return queryOptions({
    queryKey: ["app-manifest-read", appId, mode, path] as const,
    queryFn: async ({ signal }): Promise<AppManifestRead> => {
      const query = new URLSearchParams({ mode, path });
      const response = await fetch(`/api/apps/${encodeURIComponent(appId)}/manifest?${query}`, {
        credentials: "include",
        cache: "no-store",
        signal,
      });
      // A refusal may come without JSON; a granted read without it is an error.
      const body = response.ok ? await response.json() : await response.json().catch(() => null);
      return { ok: response.ok, body };
    },
    // Another route of the same app keeps its last answer while the new one
    // is read, so the page keeps the app mounted through Back and Forward.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === appId && previousQuery.queryKey[2] === mode
        ? previous
        : undefined,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

import { useQuery } from "@tanstack/react-query";
import type { ReleaseNotesRange } from "@rome/api-types/release-notes";
import { fetchJson } from "@/lib/fetch-json";

export const RELEASE_NOTES_PATH = "/api/system/release-notes";

/** Whether an answer holds any notes, rather than saying they are missing or could not be read. */
export function hasReleaseNotes(range: ReleaseNotesRange): boolean {
  return range.status === "complete" || range.status === "partial";
}

/**
 * What upgrading from `from` to `to` changes. Keyed by both versions, so a
 * changed target reads its own notes and never shows another version's. The
 * query stays idle while `to` is null.
 */
export function useReleaseNotes(from: string | null, to: string | null) {
  return useQuery<ReleaseNotesRange>({
    queryKey: ["release-notes", from, to] as const,
    enabled: to !== null,
    retry: false,
    // The server refreshes its copies after a backfill, so an answer is read
    // again on the next open once it is an hour old. The server also answers 200
    // when GitHub fails or a new release has no notes yet, which may pass within
    // seconds, so an answer without notes is read again on every open.
    staleTime: ({ state: { data } }) =>
      !data || !hasReleaseNotes(data) ? 0 : data.status === "partial" ? 60_000 : 60 * 60_000,
    // Only opening the dialog reads again. A read while it is open would swap a
    // short message for the taller placeholder, and move the buttons.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({ to: to ?? "" });
      if (from) params.set("from", from);
      return fetchJson<ReleaseNotesRange>(`${RELEASE_NOTES_PATH}?${params}`, {
        signal,
        fallback: "",
      });
    },
  });
}

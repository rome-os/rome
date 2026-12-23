import { useQuery } from "@tanstack/react-query";

/**
 * Whether this browser's Rome Cloud account can open a Rome besides this one.
 * False until Rome Cloud answers, and when it cannot be reached. Rome Cloud
 * tells this page only that much (docs/concepts/rome-cloud.md#instance-sign-in).
 */
export function useHasOtherRomes(cloudOrigin: string | null): boolean {
  const { data } = useQuery({
    queryKey: ["other-romes", cloudOrigin],
    queryFn: async () => {
      const res = await fetch(`${cloudOrigin}/api/instances/others`, { credentials: "include" });
      if (!res.ok) return false;
      const body = (await res.json()) as { others?: unknown };
      return body.others === true;
    },
    enabled: cloudOrigin !== null,
    retry: false,
    staleTime: 5 * 60_000,
  });
  return data === true;
}

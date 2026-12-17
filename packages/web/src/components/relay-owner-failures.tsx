import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { KindEntry } from "@rome/api-types/connection-kinds";
import { Skeleton } from "@/components/ui/skeleton";
import { useAppsList } from "@/hooks/use-apps";
import { appDisplayName } from "@/lib/app-display-name";
import { fetchConnectionsView } from "@/lib/connections-api";

/** Mirrors RelayOwnerFailures from @rome/core (packages/core/src/relay/drainer.ts). */
export interface RelayOwnerFailures {
  /** The name in the request's URL, such as `slack_app` or `apps/connector`.
   *  Null for the deposit URL with no name, which Rome's own email and the
   *  Connector app still use, for a name Rome cannot read, and for every owner
   *  past the first 32. */
  owner: string | null;
  /** Requests a receiver rejected. */
  rejected: number;
  /** Failed attempts; one request can count several times. */
  failed: number;
  last: { seq: number | null; status: number | null; error: string | null; at: number };
}

const APP_OWNER_PREFIX = "apps/";

/**
 * The owner's name as a guardian knows it: the app's name for `apps/<id>`, the
 * kind's name for a kind of connection, and the raw name when neither matches.
 * Null when the URL gave no name. Undefined while the list the name comes from
 * (`null`) has not loaded, since a raw name shown then would flash and change.
 */
export function relayOwnerName(
  owner: string | null,
  kinds: readonly KindEntry[] | null,
  apps: readonly { id: string; displayName: string }[] | null,
): string | null | undefined {
  if (owner === null) return null;
  if (owner.startsWith(APP_OWNER_PREFIX)) {
    const appId = owner.slice(APP_OWNER_PREFIX.length);
    return apps === null ? undefined : appDisplayName(appId, apps, appId);
  }
  if (kinds === null) return undefined;
  return findKind(kinds, owner)?.name ?? owner;
}

function findKind(kinds: readonly KindEntry[], kind: string): KindEntry | undefined {
  for (const entry of kinds) {
    if (entry.kind === kind) return entry;
    const other = entry.otherWays && findKind(entry.otherWays, kind);
    if (other) return other;
  }
  return undefined;
}

/** "5 minutes ago" in the given language, measured from `now`. Null under a
 *  minute, and for a time after `now`, which reads as "just now". Always with a
 *  number, so a day ago reads "1 day ago" rather than "yesterday". */
function timeAgo(at: number, now: number, locale: string): string | null {
  const seconds = Math.round((now - at) / 1_000);
  if (seconds < 60) return null;
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: "always" });
  if (seconds < 3_600) return formatter.format(-Math.floor(seconds / 60), "minute");
  if (seconds < 86_400) return formatter.format(-Math.floor(seconds / 3_600), "hour");
  return formatter.format(-Math.floor(seconds / 86_400), "day");
}

/** Re-renders once a minute. The relay status poll keeps the same data while
 *  nothing changes, so it does not re-render the ages by itself. */
function useMinuteTick(running: boolean): void {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => setTick((tick) => tick + 1), 60_000);
    return () => window.clearInterval(id);
  }, [running]);
}

/** Per owner, how many requests were rejected and how many attempts failed. Renders
 *  nothing for an empty list. */
export function RelayOwnerFailuresList({ failures }: { failures: RelayOwnerFailures[] }) {
  const { t, i18n } = useTranslation("settings");
  const hasFailures = failures.length > 0;
  const kinds = useQuery({
    queryKey: ["relay", "connection-kinds"] as const,
    queryFn: () => fetchConnectionsView(),
    enabled: hasFailures,
    select: (view) => view.kinds,
  });
  const appsList = useAppsList({ enabled: hasFailures });
  useMinuteTick(hasFailures);
  if (!hasFailures) return null;

  // A list that failed to load counts as loaded and empty, so its owners show
  // their raw names rather than a placeholder that never resolves.
  const kindEntries = kinds.data ?? (kinds.isError ? [] : null);
  const apps = appsList.apps ?? (appsList.error ? [] : null);

  // Read at each render, not kept from the last tick, so a failure that a poll
  // brings in between ticks is measured from now.
  const now = Date.now();
  const latestLabel = (at: number) => {
    const time = timeAgo(at, now, i18n.language);
    return time === null
      ? t("advanced.relayHealth.ownerFailures.latestJustNow")
      : t("advanced.relayHealth.ownerFailures.latest", { time });
  };
  const sorted = [...failures].sort((a, b) => b.last.at - a.last.at);
  return (
    <div className="mt-4 border-t border-border pt-4">
      <p className="mb-3 text-ui text-foreground">
        {t("advanced.relayHealth.ownerFailures.title")}
      </p>
      <dl className="space-y-3 text-ui">
        {sorted.map((entry) => {
          const name = relayOwnerName(entry.owner, kindEntries, apps);
          const counts = [
            entry.rejected > 0 &&
              t("advanced.relayHealth.ownerFailures.rejected", { count: entry.rejected }),
            entry.failed > 0 &&
              t("advanced.relayHealth.ownerFailures.failed", { count: entry.failed }),
            latestLabel(entry.last.at),
          ].filter(Boolean);
          return (
            <div
              key={entry.owner ?? ""}
              className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1"
            >
              <dt className="min-w-0 max-w-full text-muted-foreground [overflow-wrap:anywhere]">
                {name === undefined ? (
                  <Skeleton className="h-4 w-24" />
                ) : (
                  (name ?? t("advanced.relayHealth.ownerFailures.unnamedOwner"))
                )}
              </dt>
              <dd className="text-right text-foreground">{counts.join(" · ")}</dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
}

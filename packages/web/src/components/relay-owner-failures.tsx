import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { KindEntry } from "@rome/api-types/connection-kinds";
import { useAppsList } from "@/hooks/use-apps";
import { fetchConnectionsView } from "@/lib/connections-api";
import { relativeTime } from "@/lib/routine-language";

/** Mirrors RelayOwnerFailures from @rome/core (packages/core/src/relay/drainer.ts). */
export interface RelayOwnerFailures {
  /** The name in the request's URL, such as `slack_app` or `apps/connector`.
   *  Null for the deposit URL with no name, which Rome's own email and the
   *  Connector app still use, for a name Rome cannot read, and for every owner
   *  past the first 32. */
  owner: string | null;
  /** Requests Rome refused. */
  rejected: number;
  /** Failed tries; one request can count several times. */
  failed: number;
  last: { seq: number | null; status: number | null; error: string | null; at: number };
}

const APP_OWNER_PREFIX = "apps/";

/**
 * The owner's name as a guardian knows it: the app's name for `apps/<id>`, the
 * kind's name for a kind of connection, and the raw name when neither matches.
 * Null when the URL gave no name.
 */
export function relayOwnerName(
  owner: string | null,
  kinds: readonly KindEntry[],
  apps: readonly { id: string; displayName: string }[],
): string | null {
  if (owner === null) return null;
  if (owner.startsWith(APP_OWNER_PREFIX)) {
    const appId = owner.slice(APP_OWNER_PREFIX.length);
    return apps.find((app) => app.id === appId)?.displayName ?? appId;
  }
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

/** Per owner, how many requests Rome refused and how many tries failed. Renders
 *  nothing for an empty list. */
export function RelayOwnerFailuresList({ failures }: { failures: RelayOwnerFailures[] }) {
  const { t } = useTranslation("settings");
  const hasFailures = failures.length > 0;
  const kinds = useQuery({
    queryKey: ["relay", "connection-kinds"] as const,
    queryFn: fetchConnectionsView,
    enabled: hasFailures,
    select: (view) => view.kinds,
  });
  const { apps } = useAppsList({ enabled: hasFailures });
  if (!hasFailures) return null;

  const sorted = [...failures].sort((a, b) => b.last.at - a.last.at);
  return (
    <div className="mt-4 border-t border-border pt-4">
      <p className="mb-3 text-ui text-foreground">
        {t("advanced.relayHealth.ownerFailures.title")}
      </p>
      <dl className="space-y-3 text-ui">
        {sorted.map((entry) => {
          const name = relayOwnerName(entry.owner, kinds.data ?? [], apps ?? []);
          const counts = [
            entry.rejected > 0 &&
              t("advanced.relayHealth.ownerFailures.refused", { count: entry.rejected }),
            entry.failed > 0 &&
              t("advanced.relayHealth.ownerFailures.failed", { count: entry.failed }),
            t("advanced.relayHealth.ownerFailures.latest", {
              time: relativeTime(new Date(entry.last.at).toISOString()),
            }),
          ].filter(Boolean);
          return (
            <div
              key={entry.owner ?? ""}
              className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1"
            >
              <dt className="shrink-0 text-muted-foreground">
                {name ?? t("advanced.relayHealth.ownerFailures.unnamedOwner")}
              </dt>
              <dd className="text-right text-foreground">{counts.join(" · ")}</dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
}

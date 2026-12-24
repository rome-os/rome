import {
  FormRow,
  FormRowControl,
  FormRowDescription,
  FormRowHeading,
  FormRowLabel,
} from "@rome-os/ui/layout-form";
import { Spinner } from "@rome-os/ui/spinner";
import { X } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Sheet, SheetTitle } from "@/components/ui/sheet";
import { fetchJson } from "@/lib/fetch-json";
import { beginInstanceEnroll } from "@/lib/instance-enroll";
import { useRememberedCount } from "@/hooks/use-remembered-count";
import { TextSkeleton } from "@/components/inline-skeleton";

/** Mirrors GET /api/diagnosis from @rome/core. */
interface DiagnosisResponse {
  status: "ok" | "degraded";
  checkedAt: string;
  uptimeSeconds: number;
  build: { version: string | null; sha: string | null; builtAt: string | null };
  upgradedSinceLastBoot: boolean;
  previousVersion: string | null;
  instance: {
    auth: "ok" | "revoked" | "unknown" | "no_token" | "unconfigured" | "unreachable";
    accountId: string | null;
    instanceId: string | null;
  };
  database: { ok: boolean };
  relay: { configured: boolean; depositUrlConfigured: boolean };
  channels: string[];
  apps: { total: number; failed: string[]; broken: string[] };
  /** Absent from a core that predates the readings, so the card renders without
   * the rows rather than failing. */
  resources?: {
    memory: { limitBytes: number; availableBytes: number; short: boolean } | null;
    disk: { totalBytes: number; freeBytes: number; low: boolean } | null;
  };
}

type AuthStatus = DiagnosisResponse["instance"]["auth"];

// How each Rome Cloud identity outcome reads to a guardian. `revoked`/`unknown`
// are the terminal "this instance is no longer valid" signals (the only ones
// that fail the overall verdict); `unreachable` is a transient miss; `no_token`
// and `unconfigured` are expected non-error states (not enrolled / source build).
const AUTH_BADGE: Record<AuthStatus, "success" | "warning" | "destructive" | "muted"> = {
  ok: "success",
  unreachable: "warning",
  revoked: "destructive",
  unknown: "destructive",
  no_token: "muted",
  unconfigured: "muted",
};

// The states where re-running the enroll flow is the fix: Rome Cloud rejected the
// token (revoked/unknown) or there is none (no_token — e.g. after the identity
// heartbeat cleared a revoked credential). `unreachable` is transient and
// `unconfigured` is a source build, so neither offers a reconnect.
const NEEDS_RECONNECT: ReadonlySet<AuthStatus> = new Set(["revoked", "unknown", "no_token"]);

/** One row with the overall health, for a `FormRows` group. The checks open in
 *  a side sheet, along with `details`, which mounts only while the sheet is
 *  open. */
const RESULTS: DiagnosisResponse["status"][] = ["ok", "degraded"];

export function SystemDiagnosisRow({ details }: { details?: ReactNode }) {
  const { t } = useTranslation("settings");
  const [open, setOpen] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [reconnectError, setReconnectError] = useState("");
  const reconnectInFlight = useRef(false);

  async function reconnect() {
    if (reconnectInFlight.current) return;
    reconnectInFlight.current = true;
    setReconnecting(true);
    setReconnectError("");
    const result = await beginInstanceEnroll();
    // Success navigates away to Rome Cloud; we only land here on failure.
    if (!result.ok) {
      reconnectInFlight.current = false;
      setReconnectError(t("advanced.diagnosis.reconnectFailed"));
      setReconnecting(false);
    }
  }
  // Verifying identity contacts Rome Cloud on every call, so this fetches once on
  // mount rather than polling; a page reload is the way to get a fresh snapshot.
  const query = useQuery({
    queryKey: ["diagnosis"] as const,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) =>
      fetchJson<DiagnosisResponse>("/api/diagnosis", {
        signal,
        fallback: t("advanced.diagnosis.loadFailed"),
      }),
  });
  const d = query.data ?? null;
  // The last result's words hold the place of this one's, so the row wraps the same.
  const lastResult = useRememberedCount(
    "system.diagnosis",
    d ? RESULTS.indexOf(d.status) : undefined,
    -1,
  );
  const expected = query.isLoading ? RESULTS[lastResult] : undefined;

  return (
    <>
      <FormRow>
        <FormRowHeading>
          <FormRowLabel>{t("advanced.diagnosis.title")}</FormRowLabel>
          <FormRowDescription>
            {expected ? (
              <>
                <span className="sr-only">{t("advanced.diagnosis.loading")}</span>
                <TextSkeleton>{t(`advanced.diagnosis.summary.${expected}`)}</TextSkeleton>
              </>
            ) : query.isLoading ? (
              t("advanced.diagnosis.loading")
            ) : !d ? (
              t("advanced.diagnosis.loadFailed")
            ) : (
              t(`advanced.diagnosis.summary.${d.status}`)
            )}
          </FormRowDescription>
        </FormRowHeading>
        <FormRowControl>
          {expected && (
            <Badge variant="muted">
              <TextSkeleton>{t(`advanced.diagnosis.status.${expected}`)}</TextSkeleton>
            </Badge>
          )}
          {d && (
            <Badge variant={d.status === "ok" ? "success" : "destructive"}>
              {t(`advanced.diagnosis.status.${d.status}`)}
            </Badge>
          )}
          <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
            {t("advanced.diagnosis.details")}
          </Button>
        </FormRowControl>
      </FormRow>
      <Sheet
        open={open}
        onClose={() => setOpen(false)}
        ariaLabel={t("advanced.diagnosis.title")}
        widthClassName="w-full max-w-md"
      >
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-3 pt-safe">
          <SheetTitle className="flex-1 truncate text-title text-foreground">
            {t("advanced.diagnosis.title")}
          </SheetTitle>
          <IconButton
            size="sm"
            label={t("advanced.diagnosis.close")}
            icon={<X />}
            onClick={() => setOpen(false)}
          />
        </div>
        <div className="min-h-0 flex-1 space-y-6 overflow-y-auto p-4">
          {query.isLoading ? (
            <p className="text-ui text-muted-foreground">{t("advanced.diagnosis.loading")}</p>
          ) : !d ? (
            <div className="flex items-center gap-2">
              <p className="text-ui text-destructive-fg">
                {query.error instanceof Error
                  ? query.error.message
                  : t("advanced.diagnosis.loadFailed")}
              </p>
              <Button variant="outline" size="xs" onClick={() => void query.refetch()}>
                {t("advanced.diagnosis.refresh")}
              </Button>
            </div>
          ) : (
            <dl className="space-y-3 text-ui">
              <DiagRow label={t("advanced.diagnosis.version")}>
                {d.build.version ?? (
                  <span className="text-muted-foreground">
                    {t("advanced.diagnosis.unversioned")}
                  </span>
                )}
              </DiagRow>
              <DiagRow label={t("advanced.diagnosis.commit")}>
                {d.build.sha ? <span className="font-mono text-aux">{d.build.sha}</span> : <Dash />}
              </DiagRow>
              <DiagRow label={t("advanced.diagnosis.builtAt")}>
                {d.build.builtAt ? formatDate(d.build.builtAt) : <Dash />}
              </DiagRow>
              <DiagRow label={t("advanced.diagnosis.uptime")}>
                {formatUptime(d.uptimeSeconds)}
              </DiagRow>
              <DiagRow label={t("advanced.diagnosis.enrollment")}>
                <div className="flex items-center justify-end gap-2">
                  <Badge variant={AUTH_BADGE[d.instance.auth]}>
                    {t(`advanced.diagnosis.auth.${d.instance.auth}`)}
                  </Badge>
                  {NEEDS_RECONNECT.has(d.instance.auth) && (
                    <Button
                      variant="outline"
                      size="xs"
                      aria-disabled={reconnecting || undefined}
                      aria-busy={reconnecting || undefined}
                      onClick={() => void reconnect()}
                    >
                      {reconnecting ? (
                        <>
                          <Spinner
                            data-icon="inline-start"
                            label={t("advanced.diagnosis.reconnecting")}
                          />
                          <span aria-hidden>{t("advanced.diagnosis.reconnecting")}</span>
                        </>
                      ) : (
                        t("advanced.diagnosis.reconnect")
                      )}
                    </Button>
                  )}
                </div>
              </DiagRow>
              {reconnectError && (
                <p className="text-right text-aux text-destructive-fg">{reconnectError}</p>
              )}
              {d.instance.auth === "ok" && d.instance.accountId && (
                <DiagRow label={t("advanced.diagnosis.account")}>
                  <span className="break-all font-mono text-aux">{d.instance.accountId}</span>
                </DiagRow>
              )}
              <DiagRow label={t("advanced.diagnosis.database")}>
                <span className={d.database.ok ? "text-success-fg" : "text-destructive-fg"}>
                  {d.database.ok
                    ? t("advanced.diagnosis.dbReachable")
                    : t("advanced.diagnosis.dbUnreachable")}
                </span>
              </DiagRow>
              <DiagRow label={t("advanced.diagnosis.relayDepositUrl")}>
                {d.relay.configured ? (
                  <span
                    className={d.relay.depositUrlConfigured ? "text-success-fg" : "text-warning-fg"}
                  >
                    {d.relay.depositUrlConfigured
                      ? t("advanced.diagnosis.relayDepositConfigured")
                      : t("advanced.diagnosis.relayDepositMissing")}
                  </span>
                ) : (
                  <span className="text-muted-foreground">
                    {t("advanced.diagnosis.relayNotConfigured")}
                  </span>
                )}
              </DiagRow>
              <DiagRow label={t("advanced.diagnosis.channels")}>
                {d.channels.length > 0 ? (
                  d.channels.join(", ")
                ) : (
                  <span className="text-muted-foreground">
                    {t("advanced.diagnosis.noChannels")}
                  </span>
                )}
              </DiagRow>
              <DiagRow label={t("advanced.diagnosis.apps")}>
                {d.apps.failed.length === 0 && d.apps.broken.length === 0 ? (
                  t("advanced.diagnosis.appsHealthy", { count: d.apps.total })
                ) : (
                  <span className="text-destructive-fg">
                    {t("advanced.diagnosis.appsUnhealthy", {
                      count: d.apps.total,
                      ids: [...d.apps.failed, ...d.apps.broken].join(", "),
                    })}
                  </span>
                )}
              </DiagRow>
              {d.resources?.memory && (
                <ResourceRow
                  label={t("advanced.diagnosis.memory")}
                  reading={t("advanced.diagnosis.free", {
                    free: formatBytes(d.resources.memory.availableBytes),
                    total: formatBytes(d.resources.memory.limitBytes),
                  })}
                  pressed={d.resources.memory.short}
                  badge={t(
                    d.resources.memory.short ? "advanced.diagnosis.short" : "advanced.diagnosis.ok",
                  )}
                  hint={t("advanced.diagnosis.memoryShortHint")}
                />
              )}
              {d.resources?.disk && (
                <ResourceRow
                  label={t("advanced.diagnosis.disk")}
                  reading={t("advanced.diagnosis.free", {
                    free: formatBytes(d.resources.disk.freeBytes),
                    total: formatBytes(d.resources.disk.totalBytes),
                  })}
                  pressed={d.resources.disk.low}
                  badge={t(
                    d.resources.disk.low ? "advanced.diagnosis.low" : "advanced.diagnosis.ok",
                  )}
                  hint={t("advanced.diagnosis.diskLowHint")}
                />
              )}
            </dl>
          )}
          {details}
        </div>
      </Sheet>
    </>
  );
}

function DiagRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="text-right text-foreground">{children}</dd>
    </div>
  );
}

function Dash() {
  return <span className="text-muted-foreground">—</span>;
}

/** A memory or disk reading with its verdict. The hint, one sentence on what
 * the pressure means and what to do, appears only while the row is not green,
 * so a healthy page stays quiet. */
function ResourceRow({
  label,
  reading,
  pressed,
  badge,
  hint,
}: {
  label: string;
  reading: string;
  pressed: boolean;
  badge: string;
  hint: string;
}) {
  return (
    <DiagRow label={label}>
      <div className="flex flex-col items-end gap-1">
        <div className="flex items-center gap-2">
          <span>{reading}</span>
          <Badge variant={pressed ? "warning" : "success"}>{badge}</Badge>
        </div>
        {pressed && <p className="text-aux text-warning-fg">{hint}</p>}
      </div>
    </DiagRow>
  );
}

/** Whole gigabytes read better than exact bytes for a 4 GB plan or a 40 GB
 * disk, and one decimal keeps a 0.5 GB difference visible. */
function formatBytes(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatUptime(seconds: number): string {
  const d = Math.floor(seconds / 86_400);
  const h = Math.floor((seconds % 86_400) / 3_600);
  const m = Math.floor((seconds % 3_600) / 60);
  const parts: string[] = [];
  if (d > 0) parts.push(`${d}d`);
  if (h > 0) parts.push(`${h}h`);
  // Always show minutes so a fresh boot reads "0m" rather than an empty string.
  parts.push(`${m}m`);
  return parts.join(" ");
}

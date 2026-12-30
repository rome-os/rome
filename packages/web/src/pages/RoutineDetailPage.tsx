import { type CSSProperties, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ArrowLeft, Check, ChevronRight, Clock, Radio, X } from "lucide-react";
import { Spinner } from "@rome-os/ui/spinner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { InlineSkeleton } from "@/components/inline-skeleton";
import { Skeleton } from "@/components/ui/skeleton";
import { List, ListRow } from "@/components/ui/list-row";
import { formatDuration } from "@/components/agent-trace/CollapsedTraceSummary";
import { ActionExecutionTree } from "@/components/agent-trace/ActionExecutionTree";
import {
  describeOutcome,
  describeTrigger,
  hasOwnName,
  isDeviceAction,
  isScheduleTrigger,
  lastRunFailed,
  relativeTime,
  routineDisplayName,
  type BrokenEvents,
  type Routine,
  type RoutineRun,
} from "@/lib/routine-language";
import { useDeviceName } from "@/hooks/use-device-name";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { useRoutines, useRoutineRuns, useRoutineRunTrace } from "@/hooks/use-routines";
import { PageShell, PageBody, PageHeader } from "@/shell/PageShell";
import { useRememberedHeight } from "@/hooks/use-remembered-height";

// Detail view for one routine: a plain-language header over its run history,
// where each run expands to the reconstructed action-execution trace.
export default function RoutineDetailPage() {
  const { t } = useTranslation("routines");
  const { id = "" } = useParams();
  // Reuse the cached list rather than a per-routine endpoint — a deep link just
  // triggers the list fetch, which is small and already the source of truth.
  const { routines, isLoading, isFetching, isFetchedAfterMount } = useRoutines();
  const routine = routines?.find((r) => r.id === id) ?? null;
  // A cached list can predate a routine just created elsewhere (e.g. from a
  // chat card), so only call it missing once the mount refetch has settled.
  // Later background refetches don't count, so a real "not found" stays put.
  const isResolving = isLoading || (isFetching && !isFetchedAfterMount);
  useDocumentTitle(routine === null ? null : [routineDisplayName(routine), t("header.title")]);

  const header = useRememberedHeight("routine.header", id);
  const runs = useRememberedHeight("routine.runs-what", id);

  return (
    <PageShell>
      <PageBody>
        <Link
          to="/routines"
          className="inline-flex items-center gap-1 text-ui text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden />
          {t("detail.back")}
        </Link>

        {isResolving && !routine ? (
          <RoutineDetailSkeleton
            label={t("loading")}
            header={header.placeholder}
            runs={runs.placeholder}
            t={t}
          />
        ) : !routine ? (
          <p className="text-ui text-subtle-foreground">{t("detail.notFound")}</p>
        ) : (
          <>
            <div ref={header.measure}>
              <RoutineHeader routine={routine} t={t} />
            </div>
            {routine.broken && <BrokenEventsAlert broken={routine.broken} t={t} />}
            <div ref={runs.measure}>
              <WhatItRuns routine={routine} t={t} />
            </div>
            <section className="space-y-3">
              <h2 className="text-section text-foreground">{t("detail.runHistory")}</h2>
              <RunHistoryList routineId={routine.id} />
            </section>
          </>
        )}
      </PageBody>
    </PageShell>
  );
}

function RoutineDetailSkeleton({
  label,
  header,
  runs,
  t,
}: {
  label: string;
  /** The heights the header and the arguments last had, when they are known. */
  header: CSSProperties | undefined;
  runs: CSSProperties | undefined;
  t: TFunction;
}) {
  return (
    <>
      <span role="status" className="sr-only">
        {label}
      </span>
      <div aria-hidden style={header}>
        <div className="text-title">
          <InlineSkeleton className="h-5 w-48 max-w-full" />
        </div>
        <div className="mt-1 text-aux">
          <InlineSkeleton className="h-3 w-64 max-w-full" />
        </div>
      </div>
      <section className="space-y-3" style={runs}>
        <h2 className="text-section text-foreground">{t("detail.whatItRuns")}</h2>
        <dl className="space-y-2 text-aux">
          <div className="flex gap-3">
            <dt className="w-24 shrink-0 text-subtle-foreground">{t("detail.action")}</dt>
            <dd>
              <InlineSkeleton className="h-3 w-40" />
            </dd>
          </div>
        </dl>
      </section>
      <section className="space-y-3">
        <h2 className="text-section text-foreground">{t("detail.runHistory")}</h2>
        <RunHistorySkeleton />
      </section>
    </>
  );
}

/** `label` tells a screen reader the runs are loading; the page's own skeleton says so once. */
function RunHistorySkeleton({ label }: { label?: string }) {
  return (
    <List
      role={label ? "status" : undefined}
      aria-label={label}
      className="overflow-hidden rounded-12 border border-border"
    >
      {[0, 1, 2].map((row) => (
        <ListRow key={row}>
          <Skeleton className="size-4 rounded-full" />
          <Skeleton className="h-3.5 w-40" />
        </ListRow>
      ))}
    </List>
  );
}

function RoutineHeader({ routine, t }: { routine: Routine; t: TFunction }) {
  const triggerPhrase = describeTrigger(routine.trigger);
  const outcomePhrase = describeOutcome(routine);
  const hasName = hasOwnName(routine);
  const title = routineDisplayName(routine);
  const TriggerIcon = isScheduleTrigger(routine.trigger) ? Clock : Radio;

  return (
    <PageHeader
      title={title}
      titleAside={
        !routine.enabled ? (
          <Badge variant="muted">{t("routine.badgeDisabled")}</Badge>
        ) : routine.broken ? (
          <Badge variant="destructive">{t("broken.badge")}</Badge>
        ) : lastRunFailed(routine) ? (
          <Badge variant="destructive">
            <X aria-hidden />
            {t("status.failed")}
          </Badge>
        ) : null
      }
      description={
        <span className="flex items-center gap-1">
          <TriggerIcon className="size-3.5 flex-shrink-0" aria-hidden />
          <span className="min-w-0">
            <span>{triggerPhrase}</span>
            {hasName && (
              <>
                <span className="text-subtle-foreground"> · </span>
                <span>{outcomePhrase}</span>
              </>
            )}
          </span>
        </span>
      }
    />
  );
}

// Why the event the routine waits for may not reach Rome, and where to put it right.
function BrokenEventsAlert({ broken, t }: { broken: BrokenEvents; t: TFunction }) {
  return (
    <Alert variant="destructive">
      <AlertTitle>{t("broken.title")}</AlertTitle>
      <AlertDescription className="wrap-anywhere">
        {"reason" in broken
          ? broken.reason
          : t(`broken.${broken.state}`, { service: broken.service })}
      </AlertDescription>
      {"service" in broken && (
        <Button
          asChild
          size="sm"
          variant="secondary"
          className="col-start-2 mt-1 justify-self-start"
        >
          <Link to="/settings/connections">{t("broken.openConnections")}</Link>
        </Button>
      )}
    </Alert>
  );
}

// What the routine runs: the bound action id and each top-level argument (an
// agent prompt, a message), as written. The chat card that created it shows
// only its sentence, so this is where the guardian reads the rest.
function WhatItRuns({ routine, t }: { routine: Routine; t: TFunction }) {
  return (
    <section className="space-y-3">
      <h2 className="text-section text-foreground">{t("detail.whatItRuns")}</h2>
      <dl className="space-y-2 text-aux">
        <ArgRow label={t("detail.action")} value={routine.actionName} mono />
        {routine.account &&
          (isDeviceAction(routine.actionName) ? (
            <DeviceRow deviceId={routine.account} t={t} />
          ) : (
            <ArgRow label={t("detail.account")} value={routine.account} />
          ))}
        {Object.entries(routine.args).map(([key, value]) => (
          <ArgRow
            key={key}
            label={argLabel(key)}
            value={typeof value === "string" ? value : JSON.stringify(value, null, 2)}
            mono={typeof value !== "string"}
          />
        ))}
      </dl>
    </section>
  );
}

function DeviceRow({ deviceId, t }: { deviceId: string; t: TFunction }) {
  return <ArgRow label={t("detail.device")} value={useDeviceName(deviceId)} />;
}

// "agentName" -> "Agent name": readable without a per-action label table.
function argLabel(key: string): string {
  const words = key
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[._-]+/g, " ")
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function ArgRow({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex gap-3">
      <dt className="w-24 shrink-0 text-subtle-foreground wrap-anywhere">{label}</dt>
      <dd
        className={
          mono
            ? "min-w-0 whitespace-pre-wrap break-all font-mono text-foreground"
            : "min-w-0 max-w-prose whitespace-pre-wrap text-foreground wrap-anywhere"
        }
      >
        {value}
      </dd>
    </div>
  );
}

function RunHistoryList({ routineId }: { routineId: string }) {
  const { t } = useTranslation("routines");
  const { runs, isLoading, error } = useRoutineRuns(routineId, true, 25);

  if (isLoading) {
    return <RunHistorySkeleton label={t("history.loading")} />;
  }
  if (error) {
    return <p className="text-aux text-destructive-fg">{t("history.error")}</p>;
  }
  if (!runs || runs.length === 0) {
    return <p className="text-aux text-subtle-foreground">{t("history.empty")}</p>;
  }
  return (
    // A run history is a list in the document too, so the section is the `<ul>`
    // rather than a `<div>` beside one, and the hairline stays the section's.
    <List asChild className="overflow-hidden rounded-12 border border-border">
      <ul>
        {runs.map((run) => (
          <RunRow key={run.id} routineId={routineId} run={run} />
        ))}
      </ul>
    </List>
  );
}

// Recent runs read better relative ("5 minutes ago"); older ones are clearer as
// an absolute timestamp ("Jun 23, 2:04 PM") than a vague "yesterday"/weekday.
// Threshold: under 60 minutes old → relative, otherwise absolute.
const RELATIVE_WINDOW_MS = 60 * 60_000;

function runWhen(dateStr: string): string {
  const target = new Date(dateStr).getTime();
  if (Number.isNaN(target)) return relativeTime(dateStr);
  if (Math.abs(Date.now() - target) < RELATIVE_WINDOW_MS) return relativeTime(dateStr);
  return new Date(target).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function runText(run: RoutineRun, t: TFunction): string {
  const when = runWhen(run.firedAt);
  switch (run.status) {
    case "running":
      return t("history.running");
    case "pending_approval":
      return t("history.pending", { when });
    case "cancelled":
      return t("history.cancelled", { when });
    default:
      return t("history.ran", { when });
  }
}

function RunStatusIcon({ status }: { status: RoutineRun["status"] }) {
  switch (status) {
    case "success":
      return <Check className="h-4 w-4 flex-none text-success-fg" aria-hidden />;
    case "error":
      return <X className="h-4 w-4 flex-none text-destructive-fg" aria-hidden />;
    case "running":
      return <Spinner label="Routine run in progress" className="flex-none text-info-fg" />;
    case "pending_approval":
      return <Clock className="h-4 w-4 flex-none text-warning-fg" aria-hidden />;
    default:
      return <span className="h-2 w-2 flex-none rounded-full bg-muted-foreground" aria-hidden />;
  }
}

// One run: a status line that expands to its action-execution trace. The trace
// is lazy — only fetched once the row is opened.
function RunRow({ routineId, run }: { routineId: string; run: RoutineRun }) {
  const { t } = useTranslation("routines");
  const [open, setOpen] = useState(false);
  const { trace, isLoading, error } = useRoutineRunTrace(routineId, run.id, open);
  const duration = formatDuration(run.durationMs ?? undefined);

  return (
    <li>
      <ListRow asChild interactive size="sm">
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          <ChevronRight
            className={`h-4 w-4 flex-none text-subtle-foreground transition-transform ${open ? "rotate-90" : ""}`}
            aria-hidden
          />
          <RunStatusIcon status={run.status} />
          <span className="min-w-0 flex-1 truncate text-foreground">{runText(run, t)}</span>
          {duration && (
            <span className="flex-none font-mono text-aux text-muted-foreground">{duration}</span>
          )}
        </button>
      </ListRow>

      {/* The run-level error reads even when the trace is collapsed. Both this
          and the trace panel below hang off the row, so they take the row's own
          `sm` inset on the right and start under its status icon on the left. */}
      {run.error && (
        <p className="px-2 pb-2 pl-9 font-mono text-aux text-destructive-fg">{run.error}</p>
      )}

      {open && (
        <div className="border-t border-border-subtle bg-surface-muted/30 px-2 py-3 pl-9">
          <h3 className="mb-2 text-aux text-subtle-foreground">{t("detail.trace")}</h3>
          {isLoading ? (
            <p className="text-aux text-subtle-foreground">{t("detail.traceLoading")}</p>
          ) : error ? (
            <p className="text-aux text-destructive-fg">{t("detail.traceError")}</p>
          ) : !trace || trace.roots.length === 0 ? (
            <p className="text-aux text-subtle-foreground">{t("detail.noTrace")}</p>
          ) : (
            <ActionExecutionTree roots={trace.roots} />
          )}
        </div>
      )}
    </li>
  );
}

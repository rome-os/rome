/**
 * Shared status presentation for the unified Connections surface.
 *
 * `StatusIndicator` is a dot (semantic color token) + text — NOT a filled
 * `Badge`. It is the single source of the status vocabulary so the list and the
 * detail-page header render identically.
 *
 * Core says each account's status, and each kind's: the status of its account
 * that most needs the guardian (docs/design/connections.md). This module only
 * words it ("Disconnected" is banned vocabulary):
 *   working        → green dot, "Connected"
 *   needs-setup    → amber dot, "Needs setup"
 *   broken         → amber dot, "Broken" (why, as a tooltip)
 *   no account, connect unavailable → muted dot, "Unavailable" (reason tooltip)
 *   no account     → muted dot, "Not connected"
 */

import { cn } from "@/lib/utils";
import type { Connect, Status } from "@/lib/connections-api";
import { AlertTriangle } from "lucide-react";

type DotTone = "success" | "attention" | "muted";

export interface ConnectionStatus {
  label: string;
  tone: DotTone;
  /** Optional detail surfaced as a hover tooltip. */
  title?: string;
}

const BROKEN_TITLE: Record<Extract<Status, { state: "broken" }>["reason"], string> = {
  "access-refused": "The platform stopped accepting Rome's access. Give access again.",
  "account-unknown":
    "Rome doesn't know which account this is, so it hears and sends nothing. Give access again.",
};

/** Words the status core gives an account or a kind. `connect` words a kind
 *  with no account: unavailable, or not connected. */
export function connectionStatus(
  status: Status | null,
  connect: Connect | null = null,
): ConnectionStatus {
  if (status?.state === "working") return { label: "Connected", tone: "success" };
  if (status?.state === "needs-setup") {
    return {
      label: "Needs setup",
      tone: "attention",
      title: status.settings.map((setting) => setting.text).join(" "),
    };
  }
  if (status?.state === "broken") {
    return { label: "Broken", tone: "attention", title: BROKEN_TITLE[status.reason] };
  }
  if (connect && "unavailable" in connect) {
    return { label: "Unavailable", tone: "muted", title: connect.unavailable };
  }
  return { label: "Not connected", tone: "muted" };
}

const DOT_TONE: Record<DotTone, string> = {
  success: "bg-success",
  attention: "bg-warning",
  // A hollow muted dot reads as neutral without competing with the live tone.
  muted: "border border-muted-foreground/40",
};

export function StatusDot({ tone }: { tone: DotTone }) {
  return (
    <span className={cn("inline-block size-2 shrink-0 rounded-full", DOT_TONE[tone])} aria-hidden />
  );
}

/** A status dot + label, from `connectionStatus` or a status of its own. */
export function StatusIndicator({
  status: resolved,
  className,
}: {
  status: ConnectionStatus;
  className?: string;
}) {
  return (
    <span
      className={cn("inline-flex items-center gap-2 text-ui text-muted-foreground", className)}
      title={resolved.title}
    >
      <StatusDot tone={resolved.tone} />
      {resolved.tone === "attention" ? (
        <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
      ) : null}
      {resolved.label}
    </span>
  );
}

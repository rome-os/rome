/**
 * How a connection stands, as a dot with words (not a filled `Badge`). Core says
 * each account's status (docs/design/connections.md); this module words it.
 */

import { accountTitle as titleOf } from "@rome/api-types/connection-kinds";
import { AlertTriangle } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { Account, BrokenReason, Kind } from "@/lib/connections-api";
import { cn } from "@/lib/utils";

type DotTone = "success" | "attention" | "muted";

export interface ConnectionStatus {
  label: string;
  tone: DotTone;
  /** Optional detail surfaced as a hover tooltip. */
  title?: string;
}

/** An account as its platform tells it apart; the service's name where the
 *  platform names neither. */
export function accountTitle(kind: Kind, account: Account): string {
  return titleOf(account) ?? kind.name;
}

const BROKEN_WORDS: Record<BrokenReason, string> = {
  "access-refused": "signInExpired",
  "account-unknown": "accountUnknown",
  "permission-missing": "permissionMissing",
};

/** Why an account needs the guardian, and nothing for one that works. */
export function AttentionStatus({ account }: { account: Account }) {
  const { t } = useTranslation("settings");
  const { status, reconnect } = account;
  if (status.state === "working") return null;
  const words = status.state === "needs-setup" ? "needsSetup" : BROKEN_WORDS[status.reason];
  return (
    <span className="flex flex-col text-aux text-muted-foreground">
      <span className="flex items-center gap-2">
        <StatusDot tone="attention" />
        {t(`connections.accounts.${words}`)}
      </span>
      {status.state === "broken" && reconnect && "unavailable" in reconnect ? (
        <span>{reconnect.unavailable}</span>
      ) : null}
    </span>
  );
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

/** A status dot + label. */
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

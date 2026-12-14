/**
 * Shared status presentation for the unified Connections surface.
 *
 * `StatusIndicator` is a dot (semantic color token) + text — NOT a filled
 * `Badge`. It is the single source of the status vocabulary so the list and the
 * detail-page header render identically.
 *
 * Core answers how each connection stands (docs/design/connections.md), and
 * this file only words that answer:
 *   working      → green dot, "Working"
 *   needs setup  → amber dot, "Needs setup", each setting as the tooltip
 *   broken       → amber dot, "Broken", its reason as the tooltip
 *   no status    → "Unavailable" when the host cannot offer the kind (its
 *                  reason as the tooltip), else "Not connected"
 * ("Disconnected" is banned vocabulary.)
 */

import { cn } from "@/lib/utils";
import type { ConnectionCard } from "@/lib/connection-cards";
import type { ApiConnectionStatus, BrokenReason } from "@/lib/connections-api";
import { AlertTriangle } from "lucide-react";

type DotTone = "success" | "attention" | "muted";

export interface ConnectionStatus {
  label: string;
  tone: DotTone;
  /** Optional detail surfaced as a hover tooltip. */
  title?: string;
}

const BROKEN_TITLE: Record<BrokenReason, string> = {
  "access-refused": "The platform stopped accepting Rome's access. Give access again.",
  "account-unknown":
    "Rome doesn't know which account this is, so it hears and sends nothing. Give access again.",
};

/** Words core's answer for a card. */
export function connectionStatus(card: ConnectionCard): ConnectionStatus {
  const status = cardStatus(card);
  if (status?.state === "broken") {
    return { label: "Broken", tone: "attention", title: BROKEN_TITLE[status.reason] };
  }
  if (status?.state === "needs-setup") {
    return {
      label: "Needs setup",
      tone: "attention",
      title: status.settings.map((setting) => setting.text).join("\n"),
    };
  }
  if (status?.state === "working") {
    return { label: "Working", tone: "success" };
  }
  if (card.connect && !card.connect.available) {
    return {
      label: "Unavailable",
      tone: "muted",
      title: card.connect.unavailableReason ?? undefined,
    };
  }
  return { label: "Not connected", tone: "muted" };
}

const URGENCY: Record<ApiConnectionStatus["state"], number> = {
  broken: 2,
  "needs-setup": 1,
  working: 0,
};

/** The card's status. Telegram's card folds the guardian's own account
 *  under its bot, and shows whichever of the two needs the guardian more,
 *  until each account has a tile of its own (#3259 W8). */
function cardStatus(card: ConnectionCard): ApiConnectionStatus | null {
  return card.slots.reduce<ApiConnectionStatus | null>(
    (most, slot) =>
      slot.status && (!most || URGENCY[slot.status.state] > URGENCY[most.state])
        ? slot.status
        : most,
    null,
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

/**
 * A status dot + label. Pass a `ConnectionCard` (resolves the vocabulary via
 * `connectionStatus`) or a pre-resolved `ConnectionStatus`.
 */
export function StatusIndicator({
  card,
  status,
  className,
}: {
  card?: ConnectionCard;
  status?: ConnectionStatus;
  className?: string;
}) {
  const resolved = status ?? (card ? connectionStatus(card) : undefined);
  if (!resolved) return null;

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

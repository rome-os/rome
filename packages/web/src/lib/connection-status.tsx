/**
 * Shared status presentation for the unified Connections surface.
 *
 * `StatusIndicator` is a dot (semantic color token) + text — NOT a filled
 * `Badge`. It is the single source of the status vocabulary so the list and the
 * detail-page header render identically.
 *
 * Four labels, each meaning something different to the guardian
 * ("Disconnected" is banned vocabulary). Working and Broken are the
 * connection's own states (docs/design/connections.md):
 *   Working       → the platform accepts Rome's access.
 *   Broken        → the platform stopped accepting it. The account and its
 *                   agent stay until the guardian gives access again.
 *   Not connected → nothing gives Rome access yet. Open to connect.
 *   Unavailable   → it doesn't work and you *can't* fix it (host misconfig);
 *                   carries the reason as a tooltip.
 *
 * A working connection whose transport is temporarily impaired keeps the
 * Working label with an amber dot and the reason as a tooltip, since the
 * platform still accepts its grant and recovery may happen automatically.
 *
 * Mapping over the slot states of the card and the accounts folded under it:
 *   any slot broken                        → amber dot, "Broken"
 *   working, but no account known          → amber dot, "Broken"
 *   GitHub App on no repository yet        → amber dot, "Working" (reason tooltip)
 *   GitHub App waiting on new permissions  → amber dot, "Working" (reason tooltip)
 *   transient runtime degradation          → amber dot, "Working" (reason tooltip)
 *   any slot working                       → green dot, "Working"
 *   none connected + connect unavailable   → muted dot, "Unavailable" (reason tooltip)
 *   everything else                        → muted dot, "Not connected"
 */

import { cn } from "@/lib/utils";
import { cardAccounts, type ConnectionCard } from "@/lib/connection-cards";
import { AlertTriangle } from "lucide-react";

type DotTone = "success" | "attention" | "muted";

export interface ConnectionStatus {
  label: string;
  tone: DotTone;
  /** Optional detail surfaced as a hover tooltip. */
  title?: string;
  /** The amber dot clears by itself, with nothing for the guardian to do. */
  selfRetrying?: boolean;
}

/** Maps a card's slot states onto the dot+text status vocabulary. */
export function connectionStatus(card: ConnectionCard): ConnectionStatus {
  // A card speaks for the accounts folded under it too (Discord's own bots).
  const accounts = cardAccounts(card);
  const states = new Set(accounts.flatMap((account) => account.slots.map((slot) => slot.state)));
  // A broken connection surfaces even when a sibling slot still works, since
  // it needs the guardian's attention more than "1 of 2 works".
  if (states.has("broken")) {
    return {
      label: "Broken",
      tone: "attention",
      title: "The platform stopped accepting Rome's access. Give access again.",
    };
  }
  // Access works, but the channel never learned which account it is, so it
  // is not active: nothing reaches it and nothing goes out.
  if (accounts.some((account) => account.accountUnknown)) {
    return {
      label: "Broken",
      tone: "attention",
      title:
        "Rome doesn't know which account this is, so it hears and sends nothing. Give access again.",
    };
  }
  // Signed in to Rome's GitHub App, which is installed nowhere: it reaches
  // no repository until the guardian installs it on GitHub.
  if (states.has("working") && card.install?.installations === 0) {
    return {
      label: "Working",
      tone: "attention",
      title: "Rome's GitHub App isn't installed on any repository yet. Install it on GitHub.",
    };
  }
  // An installation has not approved permissions the app asks for since: what
  // needs them is refused until an owner of the account approves on GitHub.
  if (
    states.has("working") &&
    card.install?.accounts?.some((account) => account.newPermissions?.length)
  ) {
    return {
      label: "Working",
      tone: "attention",
      title: "Rome's GitHub App asks for new permissions. Approve them on GitHub.",
    };
  }
  const degradation = accounts.find((account) => account.degradation)?.degradation;
  if (degradation) {
    const retry = degradation.retryAt ? ` Automatic retry at ${degradation.retryAt}.` : "";
    return {
      label: "Working",
      tone: "attention",
      title: `${degradation.reason}${retry}`,
      selfRetrying: true,
    };
  }
  if (states.has("working")) {
    return { label: "Working", tone: "success" };
  }
  // A service the host can't offer (misconfig) is the only "you can't fix this"
  // case; everything else is a fixable "Not connected" whose specific next step
  // lives in the detail view.
  if (card.connect && !card.connect.available) {
    return {
      label: "Unavailable",
      tone: "muted",
      title: card.connect.unavailableReason ?? undefined,
    };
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

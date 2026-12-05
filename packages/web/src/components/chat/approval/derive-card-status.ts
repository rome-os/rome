import type { ApprovalCardStatus, ApprovalRecord } from "@/lib/chat-types";

export function deriveCardStatus(
  initial: ApprovalCardStatus,
  record: ApprovalRecord | null,
): ApprovalCardStatus {
  if (!record) return initial;
  if (record.status === "rejected") return "rejected";
  if (record.status === "approved" || record.status === "auto_approved") {
    if (record.executionState === "succeeded") return "executed";
    if (record.executionState === "failed") return "failed";
    if (record.executionState === "running") return "executing";
    return "approved";
  }
  return "pending";
}

export function isTerminalCardStatus(status: ApprovalCardStatus): boolean {
  return status === "rejected" || status === "executed" || status === "failed";
}

/** The approval a card shows once decided, as `GET /approvals/:id` would answer it. */
export function recordOfCard(
  approvalId: string,
  card: { status: ApprovalCardStatus; executionError?: string; resolvedBy?: string },
): ApprovalRecord {
  const decided = card.status === "rejected" ? "rejected" : "approved";
  const executionState =
    card.status === "executed"
      ? "succeeded"
      : card.status === "failed"
        ? "failed"
        : card.status === "executing"
          ? "running"
          : null;
  return {
    id: approvalId,
    status: card.status === "pending" ? "pending" : decided,
    executionState,
    executionError: card.executionError ?? null,
    resolvedBy: card.resolvedBy ?? null,
  };
}

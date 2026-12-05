import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { fetchApproval, resolveApproval } from "@/lib/chat-api";
import { sameApproval } from "@/lib/chat-helpers";
import { grantVaultSecret } from "@/lib/vault-api";
import { emitSessionsChanged } from "@/lib/session-events";
import type { ApprovalCardStatus, ApprovalRecord } from "@/lib/chat-types";
import { deriveCardStatus, isTerminalCardStatus, recordOfCard } from "./derive-card-status";

const POST_RESOLVE_REFETCH_DELAYS_MS = [250, 1000];

type Intent = "approve" | "reject";

/** The approval as the card's message shows it. Rome rewrites the message each time the approval changes. */
export interface ShownApproval {
  status: ApprovalCardStatus;
  executionError?: string;
  resolvedBy?: string;
}

export interface UseApprovalCardArgs {
  approvalId: string;
  shown: ShownApproval;
  onResolved: () => void;
}

/** What approving a vault secret sends besides the approval: the grant and the guardian's PIN. */
interface SecretGrant {
  names: string[];
  ttlMinutes: number;
  pin: string;
}

export interface UseApprovalCardResult {
  status: ApprovalCardStatus;
  isTerminal: boolean;
  /** The approval as it stands, once known: the message says so, or the server answered. */
  record: ApprovalRecord | null;
  submitting: Intent | null;
  submitError: string | null;
  /** With a `grant`, approving goes through the vault, which checks the PIN. */
  submit: (intent: Intent, grant?: SecretGrant) => Promise<void>;
}

/**
 * An approval card's state. The card's message carries it: Rome rewrites the
 * message on every change and the chat replaces it live. A card that shows
 * pending may still be one written before Rome rewrote cards, so a card not
 * yet ended reads the approval once as it shows, and again after a decision
 * made here. Nothing polls.
 */
export function useApprovalCard({
  approvalId,
  shown,
  onResolved,
}: UseApprovalCardArgs): UseApprovalCardResult {
  const { t } = useTranslation("chat");
  // What the server answered, kept only while the message says the same as
  // when it was asked: a rewritten message is newer than any answer before it.
  const [read, setRead] = useState<{ record: ApprovalRecord; shownAs: string } | null>(null);
  const [submitting, setSubmitting] = useState<Intent | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const shownKey = `${shown.status}|${shown.executionError ?? ""}|${shown.resolvedBy ?? ""}`;
  const shownKeyRef = useRef(shownKey);
  shownKeyRef.current = shownKey;
  const fromMessage = shown.status === "pending" ? null : recordOfCard(approvalId, shown);
  const record = read && read.shownAs === shownKey ? read.record : fromMessage;
  const status = deriveCardStatus(shown.status, record);
  const isTerminal = isTerminalCardStatus(status);
  const resolvedFiredRef = useRef(false);
  const mountedRef = useRef(true);

  // Stabilize onResolved via a ref so the effects below don't re-run just
  // because the parent passed a new closure.
  const onResolvedRef = useRef(onResolved);
  useEffect(() => {
    onResolvedRef.current = onResolved;
  }, [onResolved]);

  const readApproval = useRef(async () => {});
  readApproval.current = async () => {
    if (!mountedRef.current) return;
    const shownAs = shownKeyRef.current;
    const data = await fetchApproval(approvalId).catch(() => null);
    // A message rewritten meanwhile is newer than this answer.
    if (!data || !mountedRef.current || shownKeyRef.current !== shownAs) return;
    setRead((prev) =>
      prev && prev.shownAs === shownAs && sameApproval(prev.record, data)
        ? prev
        : { record: data, shownAs },
    );
  };

  // A card that has not ended reads the approval once as it shows.
  const endedOnShow = useRef(isTerminal);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => {
    mountedRef.current = true;
    if (!endedOnShow.current) void readApproval.current();
    return () => {
      mountedRef.current = false;
      for (const timer of timers.current) clearTimeout(timer);
      timers.current = [];
    };
  }, [approvalId]);

  useEffect(() => {
    if (!isTerminal || resolvedFiredRef.current) return;
    resolvedFiredRef.current = true;
    onResolvedRef.current();
  }, [isTerminal]);

  const submit = async (intent: Intent, grant?: SecretGrant) => {
    setSubmitting(intent);
    setSubmitError(null);
    try {
      if (grant) {
        // A failed grant throws an error whose message the guardian reads.
        await grantVaultSecret({ approvalId, ...grant });
      } else {
        const result = await resolveApproval(approvalId, intent);
        if (!result.ok) {
          setSubmitError(
            result.error ??
              t(
                intent === "approve"
                  ? "approvals.errors.approveStatus"
                  : "approvals.errors.rejectStatus",
                { status: result.status },
              ),
          );
          return;
        }
      }
      // Optimistic update so the badge/buttons flip immediately, before the
      // rewritten message arrives.
      const shownAs = shownKeyRef.current;
      setRead((prev) => {
        const before = prev?.record ?? record;
        return {
          shownAs,
          record:
            intent === "approve"
              ? {
                  id: approvalId,
                  status: "approved",
                  executionState: before?.executionState ?? "queued",
                  executionError: null,
                }
              : {
                  id: approvalId,
                  status: "rejected",
                  executionState: before?.executionState ?? null,
                  executionError: before?.executionError ?? null,
                },
        };
      });
      // The sidebar's "waiting" mark counts pending approvals, and a reject
      // starts no tracked turn that would refresh it.
      emitSessionsChanged();
      // Confirm with the server soon after, in case the rewritten message is slow.
      for (const delay of POST_RESOLVE_REFETCH_DELAYS_MS) {
        timers.current.push(setTimeout(() => void readApproval.current(), delay));
      }
    } catch (err) {
      setSubmitError(
        err instanceof Error
          ? err.message
          : t(
              intent === "approve"
                ? "approvals.errors.approveFallback"
                : "approvals.errors.rejectFallback",
            ),
      );
    } finally {
      setSubmitting(null);
    }
  };

  return { status, isTerminal, record, submitting, submitError, submit };
}

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { ApprovalCardStatus, PreviewPayload } from "@/lib/chat-types";
import { Button } from "@/components/ui/button";
import { useTabStatus } from "@/hooks/use-tab-status";
import { artifactLocalName } from "@/lib/artifact-name";
import {
  approvalOutcome,
  connectionAccessOutcome,
  secretAccessOutcome,
  SettledCard,
} from "@/components/chat/entries/SettledCard";
import { ApprovalPreviewBody } from "./ApprovalPreviewBody";
import { ConnectionAccessCard } from "./ConnectionAccessCard";
import { SecretAccessCard } from "./SecretAccessCard";
import { secretNames } from "./secret-names";
import { useApprovalCard } from "./use-approval-card";

/** The action whose approval draws as a key card. */
const VAULT_APPLY_ACTION = "system:vault_apply";

/** The action whose approval draws as a connection access card. */
const REQUEST_CONNECTION_ACCESS_ACTION = "core:request_connection_access";

const STATUS_BADGE_TONES: Record<ApprovalCardStatus, string> = {
  pending: "bg-warning-bg text-warning-fg border-warning-border",
  approved: "bg-success-bg text-success-fg border-success-border",
  executing: "bg-info-bg text-info-fg border-info-border",
  executed: "bg-success-bg text-success-fg border-success-border",
  rejected: "bg-destructive-bg text-destructive-fg border-destructive-border",
  failed: "bg-destructive-bg text-destructive-fg border-destructive-border",
};

export function ApprovalCard({
  approvalId,
  actionName,
  preview,
  status: shownStatus,
  executionError,
  resolvedBy,
  onResolved,
  header,
  settled = "fold",
}: {
  approvalId: string;
  actionName?: string;
  preview: PreviewPayload;
  /** The approval as the card's message shows it, which Rome rewrites as it changes. */
  status: ApprovalCardStatus;
  executionError?: string;
  resolvedBy?: string;
  onResolved: () => void;
  /** Shown at the top inside the card, such as the task it is for. */
  header?: ReactNode;
  /**
   * How it shows once decided: folded to what it asks and how it ended,
   * opening to the whole card (the default), or whole.
   */
  settled?: "fold" | "full";
}) {
  const { t } = useTranslation("chat");
  const { status, isTerminal, record, submitting, submitError, submit } = useApprovalCard({
    approvalId,
    shown: { status: shownStatus, executionError, resolvedBy },
    onResolved,
  });
  // A card written before Rome rewrote cards still says pending, so pending
  // counts only once known: an approval resolved long ago must not flash
  // Needs you on load.
  useTabStatus(record && status === "pending" ? "needs-you" : "idle");
  const resolvedActionName = actionName
    ? artifactLocalName(actionName)
    : t("approvals.fallbackActionName");
  // The key card belongs to vault_apply. Another action that returns the same preview kind reads
  // as a generic card, with its action name.
  const secretAccess =
    actionName === VAULT_APPLY_ACTION && preview.kind === "secret_access" ? preview : null;
  const connectionAccess =
    actionName === REQUEST_CONNECTION_ACCESS_ACTION && preview.kind === "connection_access"
      ? preview
      : null;
  const statusLabel = t(`approvals.status.${status}`);
  const headerTitle =
    status === "pending" ? t("approvals.headerPending") : t("approvals.headerResolved");

  if (settled === "fold" && status !== "pending") {
    return (
      <SettledCard
        // A secret-access or connection-access request folds to its one outcome line.
        title={
          secretAccess || connectionAccess
            ? null
            : preview.kind === "generic" ||
                preview.kind === "secret_access" ||
                preview.kind === "connection_access"
              ? preview.title
              : resolvedActionName
        }
        outcome={
          secretAccess
            ? secretAccessOutcome(t, secretAccess, status, record?.resolvedBy)
            : connectionAccess
              ? connectionAccessOutcome(t, connectionAccess, status, record?.resolvedBy)
              : approvalOutcome(t, status, record?.resolvedBy)
        }
        full={
          <ApprovalCard
            approvalId={approvalId}
            actionName={actionName}
            preview={preview}
            status={status}
            executionError={record?.executionError ?? undefined}
            resolvedBy={record?.resolvedBy ?? undefined}
            onResolved={onResolved}
            settled="full"
          />
        }
      />
    );
  }

  if (secretAccess) {
    return (
      <SecretAccessCard
        preview={secretAccess}
        header={header}
        pending={record !== null && status === "pending"}
        awaiting={!isTerminal && status === "pending"}
        failure={status === "failed" ? record?.executionError : null}
        submitting={submitting}
        submitError={submitError}
        submit={(intent, pin) =>
          submit(
            intent,
            pin === undefined
              ? undefined
              : {
                  names: secretNames(secretAccess),
                  ttlMinutes: secretAccess.ttlMinutes,
                  pin,
                },
          )
        }
      />
    );
  }

  if (connectionAccess) {
    return (
      <ConnectionAccessCard
        preview={connectionAccess}
        header={header}
        pending={record !== null && status === "pending"}
        awaiting={!isTerminal && status === "pending"}
        failure={status === "failed" ? record?.executionError : null}
        submitting={submitting}
        submitError={submitError}
        submit={(intent) => submit(intent)}
      />
    );
  }

  return (
    <div
      tabIndex={-1}
      data-chat-card
      data-chat-pending-card={record && status === "pending" ? "approval" : undefined}
      className="mb-3 overflow-hidden rounded-12 border border-warning-border bg-warning-bg/60"
    >
      {header ? <div className="flex min-w-0 flex-col bg-surface px-4 pt-2">{header}</div> : null}
      <div className="flex items-center justify-between border-b border-warning-border bg-warning-bg px-4 py-2">
        <div className="flex items-center gap-2 text-ui text-warning-fg">
          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 17c-.77 1.333.192 3 1.732 3z"
            />
          </svg>
          {headerTitle}
        </div>
        <span className={`rounded-full border px-2 py-1 text-badge ${STATUS_BADGE_TONES[status]}`}>
          {statusLabel}
        </span>
      </div>
      <div className="space-y-2 px-4 py-3 text-ui text-foreground">
        <div className="text-aux text-subtle-foreground">{resolvedActionName}</div>
        <ApprovalPreviewBody preview={preview} />
      </div>
      {!isTerminal && status === "pending" && (
        <div className="flex items-center justify-end gap-2 border-t border-warning-border bg-surface/60 px-4 py-2">
          {submitError && (
            <span className="mr-auto text-aux text-destructive-fg">{submitError}</span>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => submit("reject")}
            disabled={submitting !== null}
          >
            {submitting === "reject"
              ? t("approvals.actions.rejecting")
              : t("approvals.actions.reject")}
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => submit("approve")}
            disabled={submitting !== null}
          >
            {submitting === "approve"
              ? t("approvals.actions.approving")
              : t("approvals.actions.approve")}
          </Button>
        </div>
      )}
      {status === "failed" && record?.executionError && (
        <div className="border-t border-destructive-border bg-destructive-bg/60 px-4 py-2 text-aux text-destructive-fg">
          {record.executionError}
        </div>
      )}
      {(status === "approved" || status === "executing") && (
        <div className="border-t border-success-border bg-success-bg/60 px-4 py-2 text-aux text-success-fg">
          {t("approvals.footer.approvedRunning")}
        </div>
      )}
      {status === "executed" && (
        <div className="border-t border-success-border bg-success-bg/60 px-4 py-2 text-aux text-success-fg">
          {t("approvals.footer.executedSuccess")}
        </div>
      )}
      {status === "rejected" && (
        <div className="border-t border-destructive-border bg-destructive-bg/60 px-4 py-2 text-aux text-destructive-fg">
          {t("approvals.footer.rejectedNotice")}
        </div>
      )}
    </div>
  );
}

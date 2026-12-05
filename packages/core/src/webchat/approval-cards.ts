// An approval card shows its approval as it stands now. Each change of the
// approval rewrites the card in the message that holds it, and the chat's
// live view replaces that message by id, so no client asks the approval
// again and again to learn how it ended.

import type { ApprovalCardStatus } from "@rome-os/app-runtime";
import { CONCIERGE_CHAT_ID } from "@rome/api-types/concierge";
import { createLogger } from "../logger.js";
import type { ApprovalRow, ApprovalsRepository } from "../apps/repositories/approvals.js";

const log = createLogger("approval-cards");

/** What a card shows for an approval: its decision, then how its execution went. */
export function cardStatusOf(
  approval: Pick<ApprovalRow, "status" | "executionState">,
): ApprovalCardStatus {
  if (approval.status === "rejected") return "rejected";
  if (approval.status === "approved" || approval.status === "auto_approved") {
    if (approval.executionState === "succeeded") return "executed";
    if (approval.executionState === "failed") return "failed";
    if (approval.executionState === "running") return "executing";
    return "approved";
  }
  return "pending";
}

/**
 * The dashboard chat an approval's card was put in, as `sendApprovalCard`
 * chose it: the chat the approval was asked in, or the guardian's main chat
 * for one asked in none. Null for one asked on another channel.
 */
export function cardChatOf(payload: unknown): string | null {
  const context = (payload as { channelContext?: { channel?: unknown; threadId?: unknown } } | null)
    ?.channelContext;
  if (!context) return CONCIERGE_CHAT_ID;
  return context.channel === "webchat" && typeof context.threadId === "string"
    ? context.threadId
    : null;
}

/**
 * A message's content with approval `approval`'s card showing it as it
 * stands, or null when the card already does or the message holds none.
 */
export function rewriteCard(content: string, approval: ApprovalRow): string | null {
  let parts: unknown;
  try {
    parts = JSON.parse(content);
  } catch {
    return null;
  }
  if (!Array.isArray(parts)) return null;
  const status = cardStatusOf(approval);
  let changed = false;
  const next = parts.map((part: unknown) => {
    const card = part as Record<string, unknown> | null;
    if (card?.type !== "approval_card" || card.approvalId !== approval.id) return part;
    const { resolvedBy: _by, resolvedAt: _at, ...asked } = card;
    // Anyone who reads the chat reads the card, a visitor or a share link
    // included: why a run failed, and which person decided, stay on the
    // approval, which only the guardian reads.
    const shown = {
      ...asked,
      status,
      ...(approval.resolvedBy?.startsWith("rome:") ? { resolvedBy: approval.resolvedBy } : {}),
      ...(approval.resolvedAt ? { resolvedAt: approval.resolvedAt.toISOString() } : {}),
    };
    if (JSON.stringify(shown) !== JSON.stringify(card)) changed = true;
    return shown;
  });
  return changed ? JSON.stringify(next) : null;
}

/** Where approval cards are found and rewritten: the chats' messages. */
export interface ApprovalCardMessages {
  findApprovalCard(
    sessionId: string,
    approvalId: string,
  ): Promise<{ id: string; content: string } | null>;
  /** Rewrites the message and tells the chat's live view. */
  updateMessageContent(id: string, content: string): Promise<boolean>;
}

/**
 * Rewrites an approval's card each time the approval changes. Each rewrite
 * reads the approval again, one at a time per approval, so a late rewrite
 * never puts an older state back. Returns the unsubscribe.
 */
export function keepApprovalCardsCurrent(deps: {
  approvals: Pick<ApprovalsRepository, "onChanged" | "findById">;
  messages: ApprovalCardMessages;
}): () => void {
  const queues = new Map<string, Promise<void>>();
  const rewrite = async (id: string): Promise<void> => {
    const approval = await deps.approvals.findById(id);
    const chatId = approval ? cardChatOf(approval.payload) : null;
    if (!approval || !chatId) return;
    const message = await deps.messages.findApprovalCard(chatId, id);
    const content = message ? rewriteCard(message.content, approval) : null;
    if (message && content) await deps.messages.updateMessageContent(message.id, content);
  };
  return deps.approvals.onChanged(({ id }) => {
    const next = (queues.get(id) ?? Promise.resolve())
      .then(() => rewrite(id))
      .catch((error: unknown) =>
        log.warn("failed to rewrite an approval card", {
          approvalId: id,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    queues.set(id, next);
    void next.then(() => {
      if (queues.get(id) === next) queues.delete(id);
    });
  });
}

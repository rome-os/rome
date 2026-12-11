import type { DashboardIdentity } from "@rome/api-types";
import { clearAllChatDrafts } from "@/lib/chat-draft-storage";
import { invalidateNewChatDrafts } from "@/lib/new-chat-draft-storage";
import { clearAllPinnedMessages } from "@/lib/pinned-message-storage";

const SWITCHING_FROM_KEY = "rome.account-switch.from";

function identityKey(identity: DashboardIdentity): string | null {
  if (identity.kind === "guardian") return `guardian:${identity.userId}`;
  if (identity.kind === "visitor") return `visitor:${identity.accountId}`;
  return null;
}

/** Records who is leaving for Rome Cloud's account list. The person may come
 *  back as the same account, so nothing of theirs is cleared yet. */
export function markAccountSwitch(identity: DashboardIdentity): void {
  const key = identityKey(identity);
  if (key) sessionStorage.setItem(SWITCHING_FROM_KEY, key);
}

/** After a switch, drops what the browser kept for the account that left.
 *  Does nothing when the same account came back. */
export function finishAccountSwitch(identity: DashboardIdentity): void {
  const from = sessionStorage.getItem(SWITCHING_FROM_KEY);
  if (!from) return;
  sessionStorage.removeItem(SWITCHING_FROM_KEY);
  if (identityKey(identity) === from) return;
  invalidateNewChatDrafts();
  clearAllChatDrafts();
  clearAllPinnedMessages();
}

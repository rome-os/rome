import type { DashboardIdentity } from "@rome/api-types";
import { clearAllChatDrafts } from "@/lib/chat-draft-storage";
import { invalidateNewChatDrafts } from "@/lib/new-chat-draft-storage";
import { clearAllPinnedMessages } from "@/lib/pinned-message-storage";

const SWITCHING_FROM_KEY = "rome.account-switch.from";

/** How a switch that came back with the same account ended: `refused` when
 *  the picked account cannot open this Rome, `failed` for anything else. */
export type FailedSwitch = "refused" | "failed";

let failedSwitch: FailedSwitch | null = null;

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

function clearAccountData(): void {
  invalidateNewChatDrafts();
  clearAllChatDrafts();
  clearAllPinnedMessages();
}

/**
 * Runs before the first render, so no chat opens with a draft of the account
 * that left. After a switch it asks who is signed in now and drops what the
 * browser kept for the earlier account, unless the same account came back.
 * When it cannot tell who is signed in, it drops that too. Without a switch
 * under way it asks nothing.
 */
export async function settleAccountSwitch(): Promise<void> {
  const from = sessionStorage.getItem(SWITCHING_FROM_KEY);
  if (!from) return;
  sessionStorage.removeItem(SWITCHING_FROM_KEY);
  let now: string | null = null;
  try {
    const res = await fetch("/api/auth/me", { credentials: "include" });
    if (res.ok) now = identityKey((await res.json()) as DashboardIdentity);
  } catch {
    // Treated as another account below.
  }
  if (now !== from) {
    clearAccountData();
    return;
  }
  // A refused or failed switch lands on /login, which sends a signed-in
  // person on and drops the reason. It is kept here for the shell to show.
  const params = new URLSearchParams(window.location.search);
  if (window.location.pathname !== "/login") return;
  if (params.get("cloud") !== "error" && params.get("visitor") !== "error") return;
  const reason = params.get("reason");
  failedSwitch = reason === "forbidden" || reason === "not_owner" ? "refused" : "failed";
}

/** The switch that just failed, once. */
export function takeFailedSwitch(): FailedSwitch | null {
  const outcome = failedSwitch;
  failedSwitch = null;
  return outcome;
}

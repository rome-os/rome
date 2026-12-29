import type { DashboardIdentity } from "@rome/api-types";
import { clearAllChatDrafts } from "@/lib/chat-draft-storage";
import { invalidateNewChatDrafts } from "@/lib/new-chat-draft-storage";
import { clearAllPinnedMessages } from "@/lib/pinned-message-storage";
import { clearSidebarApps } from "@/lib/sidebar-apps-storage";

const SWITCHING_FROM_KEY = "rome.account-switch.from";
const IDENTITY_TIMEOUT_MS = 3000;

/** How a switch that came back with the same account ended: `refused` when
 *  the picked account cannot open this Rome, `failed` for anything else. */
export type FailedSwitch = "refused" | "failed";

let failedSwitch: FailedSwitch | null = null;

// A Rome has one guardian, and their `userId` differs between a password
// and a Rome Cloud sign-in, so the guardian is keyed by the role alone.
function identityKey(identity: DashboardIdentity): string | null {
  if (identity.kind === "guardian") return "guardian";
  if (identity.kind === "visitor") return `visitor:${identity.accountId}`;
  return null;
}

/** Records who is leaving for Rome Cloud's account list. The person may come
 *  back as the same account, so nothing of theirs is cleared yet. */
export function markAccountSwitch(identity: DashboardIdentity): void {
  const key = identityKey(identity);
  try {
    if (key) sessionStorage.setItem(SWITCHING_FROM_KEY, key);
  } catch {
    // Blocked storage must not stop the switch.
  }
}

/** The person never left, or came straight back: no switch is under way. */
export function cancelAccountSwitch(): void {
  takeSwitchingFrom();
}

function takeSwitchingFrom(): string | null {
  try {
    const from = sessionStorage.getItem(SWITCHING_FROM_KEY);
    if (from) sessionStorage.removeItem(SWITCHING_FROM_KEY);
    return from;
  } catch {
    return null;
  }
}

/** Drops what the browser kept for the account that leaves, on a switch, a sign-out or an ended session. */
export function clearAccountData(): void {
  invalidateNewChatDrafts();
  clearAllChatDrafts();
  clearAllPinnedMessages();
  clearSidebarApps();
}

/**
 * Runs before the first render, so no chat opens with a draft of the account
 * that left. After a switch it asks who is signed in now and drops what the
 * browser kept for the earlier account, unless the same account came back.
 * When it cannot tell who is signed in, it drops that too. Without a switch
 * under way it asks nothing.
 */
export async function settleAccountSwitch(): Promise<void> {
  const from = takeSwitchingFrom();
  if (!from) return;
  let now: string | null = null;
  try {
    // The first render waits on this, so a hung request must not hold the page.
    const res = await fetch("/api/auth/me", {
      credentials: "include",
      signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS),
    });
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

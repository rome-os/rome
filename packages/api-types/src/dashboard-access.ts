// Limits on the dashboard allow-list. The instance refuses a save past them, so
// the list it syncs to Rome Cloud always fits what Rome Cloud accepts.

export const DASHBOARD_ACCESS_MAX_EMAILS = 500;
/** The longest address RFC 5321 allows: a 64-character local part, `@`, and a 255-character domain. */
export const DASHBOARD_ACCESS_MAX_EMAIL_LENGTH = 320;

/** The `error` a `PUT /api/dashboard-access` past a limit answers with, under status 400. */
export type DashboardAccessLimitError = "too_many_emails" | "email_too_long";

/**
 * The first limit `emails` breaks, or null. Addresses that differ only in case
 * or surrounding spaces count once, as the saved list stores them once.
 */
export function checkDashboardAccessLimits(
  emails: readonly unknown[],
): DashboardAccessLimitError | null {
  const distinct = new Set<string>();
  for (const email of emails) {
    if (typeof email !== "string") continue;
    const trimmed = email.trim();
    if (trimmed.length > DASHBOARD_ACCESS_MAX_EMAIL_LENGTH) return "email_too_long";
    distinct.add(trimmed.toLowerCase());
  }
  return distinct.size > DASHBOARD_ACCESS_MAX_EMAILS ? "too_many_emails" : null;
}

/** An invite link that still works, as `GET /api/dashboard-access` lists it. */
export interface TeamInvite {
  /** The address that can join directly. Absent on older instances. */
  invitedEmail?: string | null;
  id: string;
  /** The link's path on this Rome, `/join/<secret>`. */
  path: string;
  /** The link's full public address, or null when this Rome has none another person can open. */
  url: string | null;
  /** When the link stops working, ISO 8601. */
  expiresAt: string;
  /** The address the link was last emailed to, or null when it was only copied. */
  sentTo: string | null;
  /**
   * The address the link's last email did not reach, or null. Cleared once an
   * email to it gets through. Absent from an instance that predates it.
   */
  undeliveredTo?: string | null;
}

/** The guardian as the Team page shows them. */
export interface TeamGuardian {
  /** The name set in Settings, or null when none is set. */
  name: string | null;
  /** The Rome Cloud email they sign in with, or null on a Rome without one. */
  email: string | null;
  /** Their Rome Cloud picture, or null when Rome Cloud reported none. */
  avatarUrl: string | null;
}

/** `GET /api/dashboard-access`. */
export interface DashboardAccessView {
  /** The members' emails. */
  cloudEmailAccess: string[];
  /** The members' emails that have signed in at least once. */
  joined: string[];
  invites: TeamInvite[];
  /** The guardian, or null while Rome has none. Absent from an older instance. */
  guardian?: TeamGuardian | null;
  /**
   * The Rome Cloud picture of each member who has one, by email. A member
   * gets one at their first sign-in. Absent from an older instance.
   */
  avatars?: Record<string, string>;
}

/** What became of an invite email: sent, failed at Rome Cloud, or not possible on this Rome. */
export type TeamInviteEmailOutcome = "sent" | "failed" | "unavailable";

/** `POST /api/team/invites` and `POST /api/team/invites/:id/resend`. */
export interface TeamInviteResult {
  invite: TeamInvite;
  /** The link's full address, or null when this Rome has no public one. */
  url: string | null;
  /** Present when an email was asked for. */
  email?: TeamInviteEmailOutcome;
}

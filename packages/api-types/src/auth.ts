// Dashboard identity wire contract. Access control: docs/design/access.md.
export type DashboardIdentity =
  | {
      kind: "guardian";
      userId: string;
      /** Human-facing guardian name. Callers must not fall back to `userId` when it is null. */
      displayName: string | null;
      avatarUrl: string | null;
      /** The Rome Cloud email the seat signs in with, or null on a password-only seat. */
      email?: string | null;
      /** Rome Cloud can sign another account in over this session. */
      canSwitchAccount?: boolean;
      /** The Rome Cloud dashboard of the signed-in account, absent when the session has no Rome Cloud account. */
      cloudDashboardUrl?: string;
    }
  | {
      kind: "visitor";
      accountId: string;
      email: string;
      /** The name of the person who holds `email`, or null when they have none. */
      displayName: string | null;
      avatarUrl: string | null;
      /** Rome Cloud can sign another account in over this session. */
      canSwitchAccount?: boolean;
      /** The Rome Cloud dashboard of the signed-in account, absent when the session has no Rome Cloud account. */
      cloudDashboardUrl?: string;
    }
  | { kind: "anonymous" };

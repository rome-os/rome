// Dashboard identity wire contract. Access control: docs/design/access.md.
export type DashboardIdentity =
  | {
      kind: "guardian";
      userId: string;
      /** Human-facing guardian name. Callers must not fall back to `userId` when it is null. */
      displayName: string | null;
      avatarUrl: string | null;
    }
  | {
      kind: "visitor";
      accountId: string;
      email: string;
      /** The name of the person who holds `email`, or null when they have none. */
      displayName: string | null;
      avatarUrl: string | null;
    }
  | { kind: "anonymous" };

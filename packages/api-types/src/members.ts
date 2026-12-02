/**
 * The wire shape of `GET /api/members`: each person with a role, and the
 * accounts that belong to them. Vocabulary: docs/design/access.md and
 * docs/design/identity.md.
 */

/** Guardian or member. */
export type MemberRole = "guardian" | "member";

/** One account that belongs to a member: the platform it is on and the
 *  platform's own id for it. */
export interface MemberAccount {
  platform: string;
  accountId: string;
}

/** A person with a role, with every account of theirs. */
export interface MemberView {
  personId: string;
  name: string | null;
  avatarUrl: string | null;
  role: MemberRole;
  accounts: MemberAccount[];
}

/** `GET /api/members`: the guardian first, then the members. */
export interface MembersResponse {
  members: MemberView[];
}

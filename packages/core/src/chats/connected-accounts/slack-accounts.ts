// The Slack accounts of the people on this Rome's team, as they connect them
// in Settings → Team: Slack names the account through Rome Cloud, and Identity
// records it as the person's. Slack issues a member's id per workspace, so a
// person has one account in each workspace. Vocabulary: docs/design/identity.md.

import type { AccountProfilesRepository } from "../../db/repositories/account-profiles.js";
import type { DrizzleDb } from "../../db/index.js";
import { type TeamAccount, teamAccounts } from "./team-accounts.js";

/** The platform of a Slack account (`@rome/api-types/platform`). */
const SLACK = "slack";

/** What Rome tells a Slack account once someone connected it. */
export const SLACK_LINK_ANSWERS = {
  added: "This Slack account is now connected to you on this Rome. Message me here any time.",
  taken:
    "This Slack account is already connected to someone else on this Rome, so it was not added.",
} as const;

/** A Slack account a person connected, with the name and avatar it showed
 *  then. */
export interface SlackAccount {
  userId: string;
  name: string | null;
  avatarUrl: string | null;
}

/** A Slack account that Slack says a person of this Rome approved. */
export interface SlackAccountLink {
  personId: string;
  teamId: string;
  userId: string;
  name: string | null;
  avatarUrl: string | null;
}

export interface SlackAccounts {
  /** The person's account in workspace `teamId`, or null. */
  of(personId: string, teamId: string): Promise<SlackAccount | null>;
  /** The account in workspace `teamId` of each person signed in with one of
   *  `emails` who connected one, by email. */
  byEmail(emails: readonly string[], teamId: string): Promise<Record<string, SlackAccount>>;
  /** Records the account as the person's and answers what to tell the
   *  account, or null for nothing. It replaces the person's earlier account
   *  in the same workspace, which then belongs to nobody. An account that
   *  belongs to someone else stays theirs, and the person keeps the one they
   *  had. */
  linked(link: SlackAccountLink): Promise<string | null>;
  /** Makes the person's accounts in workspace `teamId` belong to nobody.
   *  Answers whether they had one. */
  unlinked(personId: string, teamId: string): Promise<boolean>;
}

export function slackAccounts(
  db: DrizzleDb,
  profiles: Pick<AccountProfilesRepository, "fromMessage" | "profilesOf">,
): SlackAccounts {
  const accounts = teamAccounts(db, profiles, { platform: SLACK, answers: SLACK_LINK_ANSWERS });
  // An account's id is `<workspace>/<member>`, as a message's sender carries it.
  const inWorkspace = (teamId: string) => (accountId: string) => accountId.startsWith(`${teamId}/`);
  const seen = (account: TeamAccount): SlackAccount => ({
    userId: account.accountId.slice(account.accountId.indexOf("/") + 1),
    name: account.name,
    avatarUrl: account.avatarUrl,
  });

  return {
    async of(personId, teamId) {
      const account = await accounts.of(personId, inWorkspace(teamId));
      return account && seen(account);
    },
    async byEmail(emails, teamId) {
      const found = await accounts.byEmail(emails, inWorkspace(teamId));
      return Object.fromEntries(
        Object.entries(found).map(([email, account]) => [email, seen(account)]),
      );
    },
    async linked({ personId, teamId, userId, name, avatarUrl }) {
      const accountId = `${teamId}/${userId}`;
      const answer = await accounts.linked({
        personId,
        accountId,
        displayName: name,
        handle: null,
        avatarUrl,
      });
      // A person has one account in a workspace: the one they connected
      // last. Only once it is theirs does the earlier one go.
      if (answer === SLACK_LINK_ANSWERS.added) {
        for (const earlier of await accounts.idsOf(personId, inWorkspace(teamId))) {
          if (earlier !== accountId) await accounts.unlinked(personId, earlier);
        }
      }
      return answer;
    },
    async unlinked(personId, teamId) {
      const held = await accounts.idsOf(personId, inWorkspace(teamId));
      for (const accountId of held) await accounts.unlinked(personId, accountId);
      return held.length > 0;
    },
  };
}

// The GitHub accounts of the people on this Rome's team, as each person shows
// one in Settings → Team: GitHub names the account after the person approves
// on its page, Rome Cloud signs what GitHub said, and Identity records the
// account as the person's. It is no connection: Rome gets no access to GitHub
// through it. Rule: docs/adrs/commit-author-follows-who-asked.md.

import type { AccountProfilesRepository } from "../db/repositories/account-profiles.js";
import type { DrizzleDb } from "../db/index.js";
import { AccountTakenError, createIdentity, UnknownPersonError } from "../identity/identity.js";

/** The platform of a GitHub account (`@rome/api-types/platform`). */
export const GITHUB = "github";

/** A GitHub account a person showed, with the login and name GitHub gave then. */
export interface GitHubAccount {
  /** GitHub's numeric id for the account. */
  userId: string;
  login: string;
  name: string | null;
  avatarUrl: string | null;
}

/** What recording an account as a person's came to. */
export type GitHubLinked = "added" | "taken" | "unknown_person";

export interface GitHubAccounts {
  /** The person's GitHub account, the newest when they have several, or null. */
  of(personId: string): Promise<GitHubAccount | null>;
  /** Records the account as the person's. An account that belongs to someone
   *  else stays theirs. */
  linked(personId: string, account: GitHubAccount): Promise<GitHubLinked>;
  /** Makes the person's GitHub accounts belong to nobody. Answers whether
   *  there was one. */
  unlinked(personId: string): Promise<boolean>;
}

const USER_ID = /^\d+$/;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export function githubAccounts(
  db: DrizzleDb,
  profiles: Pick<AccountProfilesRepository, "fromMessage" | "profilesOf">,
): GitHubAccounts {
  const identity = createIdentity(db);

  return {
    async of(personId) {
      const account = (await identity.accountsOfNewestFirst(personId)).find(
        (candidate) => candidate.platform === GITHUB,
      );
      if (!account) return null;
      const [profile] = await profiles.profilesOf([{ platform: GITHUB, id: account.accountId }]);
      // The login makes the commit address, so an account without one is
      // treated as none.
      if (!profile?.handle) return null;
      return {
        userId: account.accountId,
        login: profile.handle,
        name: profile.displayName || null,
        avatarUrl: profile.avatarUrl || null,
      };
    },
    async linked(personId, { userId, login, name, avatarUrl }) {
      if (!USER_ID.test(userId) || !LOGIN.test(login)) return "taken";
      try {
        await identity.addAccount(personId, { platform: GITHUB, accountId: userId });
      } catch (error) {
        if (error instanceof AccountTakenError) return "taken";
        if (error instanceof UnknownPersonError) return "unknown_person";
        throw error;
      }
      await profiles.fromMessage(
        { platform: GITHUB, id: userId },
        { displayName: name, handle: login, avatarUrl },
      );
      return "added";
    },
    async unlinked(personId) {
      const accounts = (await identity.accountsOf(personId)).filter(
        (account) => account.platform === GITHUB,
      );
      for (const account of accounts) await identity.removeAccount(account);
      return accounts.length > 0;
    },
  };
}

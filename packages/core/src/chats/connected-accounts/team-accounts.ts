// The accounts the people on this Rome's team connect in Settings → Team, on
// one platform: the platform's own page names the account through Rome Cloud,
// and Identity records it as the person's. Slack's go through it; Discord's
// still have their own copy (discord-accounts.ts). Vocabulary:
// docs/design/identity.md.

import type { AccountProfilesRepository } from "../../db/repositories/account-profiles.js";
import type { DrizzleDb } from "../../db/index.js";
import {
  AccountTakenError,
  createIdentity,
  ROME_CLOUD_EMAIL_PLATFORM,
  UnknownPersonError,
} from "../../identity/identity.js";
import { createLogger } from "../../logger.js";

const log = createLogger("team-accounts");

/** An account a person connected, with the name and avatar it showed then. */
export interface TeamAccount {
  accountId: string;
  name: string | null;
  avatarUrl: string | null;
}

/** An account that its platform says a person of this Rome approved. */
export interface TeamAccountLink {
  personId: string;
  accountId: string;
  displayName: string | null;
  handle: string | null;
  avatarUrl: string | null;
}

export interface TeamAccounts {
  /** The ids of the person's accounts on the platform that `among` takes,
   *  newest first. */
  idsOf(personId: string, among?: (accountId: string) => boolean): Promise<string[]>;
  /** The person's account on the platform, the newest of those `among`
   *  takes when they have several, or null. */
  of(personId: string, among?: (accountId: string) => boolean): Promise<TeamAccount | null>;
  /** The account of each person signed in with one of `emails` who connected
   *  one, by email. */
  byEmail(
    emails: readonly string[],
    among?: (accountId: string) => boolean,
  ): Promise<Record<string, TeamAccount>>;
  /** Records the account as the person's and answers what to tell the
   *  account, or null for nothing. An account that belongs to someone else
   *  stays theirs. */
  linked(link: TeamAccountLink): Promise<string | null>;
  /** Makes the person's account belong to nobody. Nothing for an account
   *  that is not theirs. */
  unlinked(personId: string, accountId: string): Promise<void>;
}

export function teamAccounts(
  db: DrizzleDb,
  profiles: Pick<AccountProfilesRepository, "fromMessage" | "profilesOf">,
  on: {
    /** The platform of the accounts (`@rome/api-types/platform`). */
    platform: string;
    /** What Rome tells an account once someone connected it. */
    answers: { added: string; taken: string };
  },
): TeamAccounts {
  const identity = createIdentity(db);
  const { platform } = on;

  async function of(
    personId: string,
    among: (accountId: string) => boolean = () => true,
  ): Promise<TeamAccount | null> {
    const account = (await identity.accountsOfNewestFirst(personId)).find(
      (candidate) => candidate.platform === platform && among(candidate.accountId),
    );
    if (!account) return null;
    const [profile] = await profiles.profilesOf([{ platform, id: account.accountId }]);
    return {
      accountId: account.accountId,
      name: profile?.displayName || profile?.handle || null,
      avatarUrl: profile?.avatarUrl || null,
    };
  }

  return {
    of,
    async idsOf(personId, among = () => true) {
      return (await identity.accountsOfNewestFirst(personId))
        .filter((account) => account.platform === platform && among(account.accountId))
        .map((account) => account.accountId);
    },
    async byEmail(emails, among) {
      const found: Record<string, TeamAccount> = {};
      for (const email of emails) {
        const person = await identity.personOf({
          platform: ROME_CLOUD_EMAIL_PLATFORM,
          accountId: email,
        });
        const account = person && (await of(person.id, among));
        if (account) found[email] = account;
      }
      return found;
    },
    async linked({ personId, accountId, displayName, handle, avatarUrl }) {
      try {
        await identity.addAccount(personId, { platform, accountId });
      } catch (error) {
        if (error instanceof AccountTakenError) return on.answers.taken;
        if (error instanceof UnknownPersonError) {
          log.warn("an account came back for a person this Rome no longer knows", { platform });
          return null;
        }
        throw error;
      }
      await profiles
        .fromMessage({ platform, id: accountId }, { displayName, handle, avatarUrl })
        .catch(() => {});
      return on.answers.added;
    },
    async unlinked(personId, accountId) {
      const owner = await identity.personOf({ platform, accountId });
      if (owner?.id === personId) await identity.removeAccount({ platform, accountId });
    },
  };
}

// The Discord accounts of the people on this Rome's team, as they connect them
// in Settings → Team: Rome's Discord bot reads the account through Rome Cloud,
// and Identity records it as the person's. Vocabulary: docs/design/identity.md.

import type { AccountProfilesRepository } from "../../db/repositories/account-profiles.js";
import type { DrizzleDb } from "../../db/index.js";
import {
  AccountTakenError,
  createIdentity,
  ROME_CLOUD_EMAIL_PLATFORM,
  UnknownPersonError,
} from "../../identity/identity.js";
import { createLogger } from "../../logger.js";

const log = createLogger("discord-accounts");

/** The platform of a Discord account (`@rome/api-types/platform`). */
const DISCORD = "discord";

/** What Rome tells a Discord account once someone connected it. */
export const DISCORD_LINK_ANSWERS = {
  added: "This Discord account is now connected to you on this Rome. Message me here any time.",
  taken:
    "This Discord account is already connected to someone else on this Rome, so it was not added.",
} as const;

/** A Discord account a person connected, with the name and avatar it
 *  showed then. */
export interface DiscordAccount {
  userId: string;
  name: string | null;
  avatarUrl: string | null;
}

/** A Discord account that Discord says a person of this Rome approved. */
export interface DiscordAccountLink {
  personId: string;
  userId: string;
  username: string;
  globalName: string | null;
  avatarUrl: string | null;
}

export interface DiscordAccounts {
  /** The person's Discord account, the newest when they have several, or null. */
  of(personId: string): Promise<DiscordAccount | null>;
  /** The Discord account of each person signed in with one of `emails` who
   *  connected one, by email. */
  byEmail(emails: readonly string[]): Promise<Record<string, DiscordAccount>>;
  /** Records the account as the person's and answers what to tell the
   *  account, or null for nothing. An account that belongs to someone else
   *  stays theirs. */
  linked(link: DiscordAccountLink): Promise<string | null>;
  /** Makes the person's account belong to nobody. Nothing for an account
   *  that is not theirs. */
  unlinked(personId: string, userId: string): Promise<void>;
}

export function discordAccounts(
  db: DrizzleDb,
  profiles: Pick<AccountProfilesRepository, "fromMessage" | "profilesOf">,
): DiscordAccounts {
  const identity = createIdentity(db);

  async function of(personId: string): Promise<DiscordAccount | null> {
    const account = (await identity.accountsOfNewestFirst(personId)).find(
      (candidate) => candidate.platform === DISCORD,
    );
    if (!account) return null;
    const [profile] = await profiles.profilesOf([{ platform: DISCORD, id: account.accountId }]);
    return {
      userId: account.accountId,
      name: profile?.displayName || profile?.handle || null,
      avatarUrl: profile?.avatarUrl || null,
    };
  }

  return {
    of,
    async byEmail(emails) {
      const found: Record<string, DiscordAccount> = {};
      for (const email of emails) {
        const person = await identity.personOf({
          platform: ROME_CLOUD_EMAIL_PLATFORM,
          accountId: email,
        });
        const account = person && (await of(person.id));
        if (account) found[email] = account;
      }
      return found;
    },
    async linked({ personId, userId, username, globalName, avatarUrl }) {
      try {
        await identity.addAccount(personId, { platform: DISCORD, accountId: userId });
      } catch (error) {
        if (error instanceof AccountTakenError) return DISCORD_LINK_ANSWERS.taken;
        if (error instanceof UnknownPersonError) {
          log.warn("a Discord account came back for a person this Rome no longer knows");
          return null;
        }
        throw error;
      }
      await profiles
        .fromMessage(
          { platform: DISCORD, id: userId },
          { displayName: globalName || null, handle: username || null, avatarUrl },
        )
        .catch(() => {});
      return DISCORD_LINK_ANSWERS.added;
    },
    async unlinked(personId, userId) {
      const owner = await identity.personOf({ platform: DISCORD, accountId: userId });
      if (owner?.id === personId) {
        await identity.removeAccount({ platform: DISCORD, accountId: userId });
      }
    },
  };
}

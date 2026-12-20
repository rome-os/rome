// Whether a person agreed that the commits Rome's agent makes for them carry
// their GitHub name. Showing a GitHub account in Settings → Team is agreeing;
// a person who said no, or took their account away, is recorded here so Rome
// does not ask again. Rome also records that it asked, so it asks once. Rule:
// docs/adrs/commit-author-follows-who-asked.md.

import type { SettingsRepository } from "../db/repositories/settings.js";

/** The settings key that holds every person's answer. Person ids never come
 *  back for anyone else, so the id of a person since removed only lingers. */
export const COMMIT_CREDIT_KEY = "commitCredit";

interface Stored {
  declined?: string[];
  asked?: string[];
}

export interface CommitCreditChoices {
  /** Whether the person said their name stays off commits. */
  declined(personId: string): Promise<boolean>;
  /** Whether Rome already asked the person. */
  asked(personId: string): Promise<boolean>;
  /** Records that the person said no. */
  decline(personId: string): Promise<void>;
  /** Forgets a no, as when the person shows their GitHub account after all. */
  undecline(personId: string): Promise<void>;
  /** Records that Rome asked the person, and answers whether it had already. */
  markAsked(personId: string): Promise<boolean>;
}

export function commitCreditChoices(
  settings: Pick<SettingsRepository, "get" | "set">,
): CommitCreditChoices {
  const read = async (): Promise<Required<Stored>> => {
    const stored = (await settings.get<Stored>(COMMIT_CREDIT_KEY)) ?? {};
    const list = (value: unknown) =>
      Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
    return { declined: list(stored.declined), asked: list(stored.asked) };
  };
  const change = async (edit: (stored: Required<Stored>) => Required<Stored>) =>
    settings.set(COMMIT_CREDIT_KEY, edit(await read()));
  const adding = (list: string[], id: string) => (list.includes(id) ? list : [...list, id]);

  return {
    async declined(personId) {
      return (await read()).declined.includes(personId);
    },
    async asked(personId) {
      return (await read()).asked.includes(personId);
    },
    async decline(personId) {
      await change((stored) => ({ ...stored, declined: adding(stored.declined, personId) }));
    },
    async undecline(personId) {
      await change((stored) => ({
        ...stored,
        declined: stored.declined.filter((id) => id !== personId),
      }));
    },
    async markAsked(personId) {
      const stored = await read();
      if (stored.asked.includes(personId)) return true;
      await settings.set(COMMIT_CREDIT_KEY, { ...stored, asked: [...stored.asked, personId] });
      return false;
    },
  };
}

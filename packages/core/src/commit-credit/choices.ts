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
  settings: Pick<SettingsRepository, "get" | "update">,
): CommitCreditChoices {
  const lists = (stored: unknown): Required<Stored> => {
    const value = (stored ?? {}) as Stored;
    const list = (ids: unknown) =>
      Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
    return { declined: list(value.declined), asked: list(value.asked) };
  };
  const read = async () => lists(await settings.get<Stored>(COMMIT_CREDIT_KEY));
  // One transaction for each change, so two people's changes never overwrite each other.
  const change = (edit: (stored: Required<Stored>) => Required<Stored>) =>
    settings.update(COMMIT_CREDIT_KEY, (stored) => edit(lists(stored)));
  const adding = (list: string[], id: string) => (list.includes(id) ? list : [...list, id]);

  return {
    async declined(personId) {
      return (await read()).declined.includes(personId);
    },
    async asked(personId) {
      return (await read()).asked.includes(personId);
    },
    async decline(personId) {
      change((stored) => ({ ...stored, declined: adding(stored.declined, personId) }));
    },
    async undecline(personId) {
      change((stored) => ({
        ...stored,
        declined: stored.declined.filter((id) => id !== personId),
      }));
    },
    async markAsked(personId) {
      let already = false;
      change((stored) => {
        already = stored.asked.includes(personId);
        return { ...stored, asked: adding(stored.asked, personId) };
      });
      return already;
    },
  };
}

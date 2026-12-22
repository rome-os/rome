// What a member chose about the commits Rome's agent makes for them. Showing a
// GitHub account in Settings → Team is agreeing to carry their name; besides
// that, Rome records who said never, and who took their account away without
// saying never, whom the card asks again. Rome also records that it told a
// member where no card shows, so it tells them once. Rule:
// docs/adrs/commit-author-follows-who-asked.md.

import type { SettingsRepository } from "../db/repositories/settings.js";

/** The settings key that holds every person's answer. Person ids never come
 *  back for anyone else, so the id of a person since removed only lingers. */
export const COMMIT_CREDIT_KEY = "commitCredit";

interface Stored {
  /** Said their name never goes on commits. Before removing an account and
   *  saying never were told apart, removing one landed here too. */
  declined?: string[];
  /** Took their GitHub account away, and did not say never. */
  removed?: string[];
  /** Told where no card shows. */
  asked?: string[];
}

export interface CommitCreditChoices {
  /** Whether the person said their name never goes on commits. */
  declined(personId: string): Promise<boolean>;
  /** Whether the person took their GitHub account away, and did not say never. */
  removed(personId: string): Promise<boolean>;
  /** Records that the person said never. */
  decline(personId: string): Promise<void>;
  /** Forgets a never: Rome asks again before their next commit. */
  undecline(personId: string): Promise<void>;
  /** Records that the person took their GitHub account away, and forgets
   *  that Rome told them where no card shows. */
  markRemoved(personId: string): Promise<void>;
  /** Forgets a never and a removal, as when the person shows their GitHub account. */
  linked(personId: string): Promise<void>;
  /** Records that Rome told the person, and answers whether it had already. */
  markAsked(personId: string): Promise<boolean>;
}

export function commitCreditChoices(
  settings: Pick<SettingsRepository, "get" | "update">,
): CommitCreditChoices {
  const lists = (stored: unknown): Required<Stored> => {
    const value = (stored ?? {}) as Stored;
    const list = (ids: unknown) =>
      Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
    return {
      declined: list(value.declined),
      removed: list(value.removed),
      asked: list(value.asked),
    };
  };
  const read = async () => lists(await settings.get<Stored>(COMMIT_CREDIT_KEY));
  // One transaction for each change, so two people's changes never overwrite each other.
  const change = (edit: (stored: Required<Stored>) => Required<Stored>) =>
    settings.update(COMMIT_CREDIT_KEY, (stored) => edit(lists(stored)));
  const adding = (list: string[], id: string) => (list.includes(id) ? list : [...list, id]);
  const without = (list: string[], id: string) => list.filter((each) => each !== id);

  return {
    async declined(personId) {
      return (await read()).declined.includes(personId);
    },
    async removed(personId) {
      return (await read()).removed.includes(personId);
    },
    async decline(personId) {
      change((stored) => ({ ...stored, declined: adding(stored.declined, personId) }));
    },
    async undecline(personId) {
      change((stored) => ({ ...stored, declined: without(stored.declined, personId) }));
    },
    async markRemoved(personId) {
      // Told once more where no card shows, too.
      change((stored) => ({
        ...stored,
        removed: adding(stored.removed, personId),
        asked: without(stored.asked, personId),
      }));
    },
    async linked(personId) {
      change((stored) => ({
        ...stored,
        declined: without(stored.declined, personId),
        removed: without(stored.removed, personId),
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

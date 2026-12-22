// Who a turn's commits name as their author, from who the turn acts for. Rule:
// docs/adrs/commit-author-follows-who-asked.md.

import type { TurnActor, TurnActsEvent } from "../agent/index.js";
import type { CommitCreditChoices } from "./choices.js";
import type { GitHubAccounts } from "./github-accounts.js";
import type { ChatGitIdentities, CommitAuthor } from "./git-identity.js";

export interface CommitAuthorsDeps {
  accounts: Pick<GitHubAccounts, "of">;
  choices: Pick<CommitCreditChoices, "declined">;
  /** The person a member's Rome Cloud account is, or null for nobody. */
  personOfAccount: (accountId: string) => Promise<string | null>;
}

/**
 * Who the commits of a turn acting for `actor` name. The guardian, and work no
 * person started, keep this Rome's own identity; a routine acts for the person
 * who made it. A member is named when they showed their GitHub account; anyone
 * else, and a turn of several people's inputs, is Rome.
 */
export function commitAuthors(deps: CommitAuthorsDeps) {
  return async (actor: TurnActor | undefined, severalPeople: boolean): Promise<CommitAuthor> => {
    if (severalPeople) return { kind: "rome", why: "several_people" };
    if (!actor || actor.kind === "guardian") return { kind: "guardian" };
    if (actor.kind === "community") return { kind: "rome", why: "community" };
    if (actor.kind !== "visitor" || !actor.accountId) return { kind: "rome", why: "no_person" };
    const personId = await deps.personOfAccount(actor.accountId);
    if (!personId) return { kind: "rome", why: "no_person" };
    const account = await deps.accounts.of(personId);
    if (account) {
      return {
        kind: "person",
        personId,
        userId: account.userId,
        login: account.login,
        name: account.name,
      };
    }
    return {
      kind: "rome",
      why: (await deps.choices.declined(personId)) ? "declined" : "undecided",
      personId,
    };
  };
}

/** Writes the author of each turn into its chat's git config, which the
 *  chat's tools find through GIT_CONFIG_GLOBAL. When Rome cannot tell who
 *  the author is, it names itself rather than keep the last turn's person. */
export function turnCommitAuthor(
  identities: Pick<ChatGitIdentities, "owns" | "write">,
  authorOf: ReturnType<typeof commitAuthors>,
) {
  return async ({ toolEnv, actor, severalPeople }: TurnActsEvent): Promise<void> => {
    const config = toolEnv.GIT_CONFIG_GLOBAL;
    if (!config || !identities.owns(config)) return;
    const author = await authorOf(actor, severalPeople).catch(
      (): CommitAuthor => ({ kind: "rome", why: "no_person" }),
    );
    identities.write(config, author);
  };
}

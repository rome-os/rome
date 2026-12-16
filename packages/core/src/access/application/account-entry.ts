// Entry for an account on a platform: who a message, a command or a press lets
// in. Contract: docs/design/access.md.

import type { DrizzleDb } from "../../db/index.js";
import { createLogger } from "../../logger.js";
import type { Entry, EntryPort } from "../../participation/entry.js";
import { type CommunityActor, guardianActor } from "../session-actor.js";
import type { TeamActor } from "../team.js";
import { VisitorProfilesRepository } from "../visitor-profiles.js";
import { memberContext, ROME_CLOUD_EMAIL_PLATFORM } from "./members.js";

const log = createLogger("entry");

/** How an email connection names a sender whose address it could not verify.
 *  Compared as Identity compares accounts: trimmed and in lower case. */
const UNVERIFIED_EMAIL = "unauthenticated:";

export interface AccountEntryDeps {
  db: DrizzleDb;
}

/** Who an account lets in, or whether Rome knows it at all. */
export type AccountEntry =
  | { kind: "entered"; person: TeamActor }
  /** An account that belongs to nobody, in a trusted community. */
  | { kind: "community"; account: CommunityActor }
  | { kind: "unknown" }
  | { kind: "refused" };

const REFUSED: AccountEntry = { kind: "refused" };

/**
 * Answers who `account` lets in, as the actor of the work it starts: the
 * guardian or a member at the moment of the call. An account nobody holds is a
 * community account when `installation`, the one the platform says the sender
 * belongs to, is trusted at the moment of the call, and unknown otherwise.
 * A person with no role, an
 * account not named or verified and, logged, a member whose sign-in cannot be
 * found and an answer that cannot be had are refused.
 */
export function accountEntry(deps: AccountEntryDeps) {
  const members = memberContext(deps.db);

  const profiles = new VisitorProfilesRepository(deps.db);

  /** The guardian, by one of their own accounts. */
  const guardian = async (): Promise<AccountEntry> => {
    const actor = await guardianActor(deps.db);
    return actor?.kind === "guardian"
      ? { kind: "entered", person: { ...actor, via: "account" } }
      : REFUSED;
  };

  /** A member as their own sign-in names them. A member adds an account only
   *  while signed in, so one whose sign-in cannot be found is refused. */
  const member = async (personId: string): Promise<AccountEntry> => {
    const accounts = await members.identity.accountsOf(personId);
    const email = accounts.find((each) => each.platform === ROME_CLOUD_EMAIL_PLATFORM)?.accountId;
    const accountId = email ? await profiles.accountIdOf(email) : null;
    if (!email || !accountId) {
      log.warn("a member's sign-in could not be found", { personId });
      return REFUSED;
    }
    return { kind: "entered", person: { kind: "visitor", accountId, email } };
  };

  return async (account: {
    platform: string;
    id: string;
    installation?: string;
  }): Promise<AccountEntry> => {
    const { platform, id, installation } = account;
    if (!platform || !id.trim()) return REFUSED;
    if (platform === "email" && id.trim().toLowerCase().startsWith(UNVERIFIED_EMAIL))
      return REFUSED;
    try {
      const person = await members.identity.personOf({ platform, accountId: id });
      const role = person ? await members.access.roleOf(person.id) : null;
      if (role === "guardian") return await guardian();
      if (person && role === "member") return await member(person.id);
      if (person) return REFUSED;
      return installation && (await members.access.isTrusted(installation))
        ? {
            kind: "community",
            account: {
              kind: "community",
              account: { platform, id },
              installationId: installation,
              role: "member",
            },
          }
        : { kind: "unknown" };
    } catch (err) {
      log.warn("could not tell who an account is", {
        platform,
        error: err instanceof Error ? err.name : "unknown",
      });
      return REFUSED;
    }
  };
}

/** Access's answer as Participation's entry. A community account is let in as
 *  itself, so the work it starts runs as that account. */
export function entryOfAccount(answer: AccountEntry): Entry<TeamActor | CommunityActor> {
  return answer.kind === "community" ? { kind: "entered", person: answer.account } : answer;
}

/** {@link accountEntry} as the entry Participation asks once for each message,
 *  command and press. */
export function accountEntryPort(deps: AccountEntryDeps): EntryPort<TeamActor | CommunityActor> {
  const enter = accountEntry(deps);
  return { enter: async (account) => entryOfAccount(await enter(account)) };
}

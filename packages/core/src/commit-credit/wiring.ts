// Commit credit as the rest of Rome takes it: each chat's git config, who each
// turn acts for, the GitHub row of Settings → Team and `commit_credit`. Rule:
// docs/adrs/commit-author-follows-who-asked.md.

import type { Hono } from "hono";
import type { RomeTool, TurnActor, TurnActsEvent } from "../agent/index.js";
import type { SessionToolContext } from "../core/session-tools.js";
import { createLogger } from "../logger.js";
import { commitAuthors, turnCommitAuthor } from "./author.js";
import type { CommitCreditChoices } from "./choices.js";
import type { GitHubAccounts } from "./github-accounts.js";
import { ChatGitIdentities, type CommitAuthor } from "./git-identity.js";
import type { GitHubLinkCloud } from "./rome-cloud.js";
import { teamGitHubRoutes } from "./routes.js";
import { commitCreditTools } from "./tool.js";

const log = createLogger("commit-credit");

/** How long a chat's git folder stays once no turn wrote its author. */
const IDLE_CHAT_GIT_MS = 30 * 24 * 60 * 60 * 1000;

export interface CommitCreditDeps {
  /** Where the chats' git configs and Rome's hooks live. */
  root: string;
  accounts: GitHubAccounts;
  choices: CommitCreditChoices;
  cloud: GitHubLinkCloud;
  /** This Rome's own origin, or null. */
  origin: () => string | null;
  /** The person a member's Rome Cloud account is, or null. */
  personOfAccount: (accountId: string) => Promise<string | null>;
  /** The name Rome knows a person by, or null. */
  nameOf: (personId: string) => Promise<string | null>;
  /** Whether anyone but the guardian is on the team. */
  hasMembers: () => Promise<boolean>;
  /** The member whose own browser made the request, or null. */
  member: () => Promise<string | null>;
  /** The Rome Cloud account of the person the request runs for. */
  requester: () => Promise<string | undefined>;
}

export interface CommitCredit {
  /** Each chat's global git config. Absent when Rome could not write its
   *  hooks: the chats then read the user's own config, as before. */
  gitConfigFor?: (continuityKey: string) => string;
  turnActs?: (event: TurnActsEvent) => Promise<void>;
  routes: Hono;
  tools: (context: SessionToolContext) => Promise<RomeTool[]>;
}

export function commitCredit(deps: CommitCreditDeps): CommitCredit {
  const identities = new ChatGitIdentities(deps.root);
  let ready = false;
  try {
    identities.prepare();
    identities.prune(IDLE_CHAT_GIT_MS);
    ready = true;
  } catch (error) {
    log.warn("could not write Rome's git hooks; commits keep this Rome's own identity", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  const authorOf = commitAuthors(deps);
  // The author each chat's last turn named, by its git config, which
  // `commit_credit` tells the agent. A turn of several people's inputs is
  // known only here.
  const named = new Map<string, CommitAuthor>();
  const write = turnCommitAuthor(
    {
      owns: (config) => identities.owns(config),
      write: (config, author) => {
        identities.write(config, author);
        if (named.size >= 1_000) named.clear();
        named.set(config, author);
      },
    },
    authorOf,
  );

  return {
    ...(ready
      ? {
          gitConfigFor: (continuityKey: string) => identities.configFor(continuityKey),
          turnActs: write,
        }
      : {}),
    routes: teamGitHubRoutes({
      cloud: deps.cloud,
      accounts: deps.accounts,
      choices: deps.choices,
      member: deps.member,
      requester: deps.requester,
      origin: deps.origin,
    }),
    async tools(context) {
      if (!ready || !(await deps.hasMembers().catch(() => false))) return [];
      return commitCreditTools({
        authorOf: async () =>
          named.get(identities.configPath(context.channelThreadKey)) ??
          authorOf(context.getTurnActor?.() as TurnActor | undefined, false),
        choices: deps.choices,
        nameOf: deps.nameOf,
        origin: deps.origin,
        widgets: context.widgets,
        threadContext: context.getThreadContext,
      });
    },
  };
}

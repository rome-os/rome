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

/** How long a chat's git folder stays once no turn ran in it. */
const IDLE_CHAT_GIT_MS = 30 * 24 * 60 * 60 * 1000;
/** How often a running Rome looks for idle chats' git folders. */
const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;

export interface CommitCreditDeps {
  /** Where the chats' git configs live. */
  root: string;
  accounts: GitHubAccounts;
  choices: CommitCreditChoices;
  cloud: GitHubLinkCloud;
  /** This Rome's own origin, or null. */
  origin: () => string | null;
  /** The person a member's Rome Cloud account is, or null. */
  personOfAccount: (accountId: string) => Promise<string | null>;
  /** The people who sent the turn's messages. */
  participants: (sessionId: string, turnId: string) => Promise<string[]>;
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
  /** Each chat's global git config. */
  gitConfigFor: (continuityKey: string) => string;
  turnActs: (event: TurnActsEvent) => Promise<void>;
  /** An exact fork's tools' environment: on a Rome with no members, the
   *  source's when its config names whom the fork acts for; else the fork's
   *  own config, which names them. */
  forkToolEnv: (input: {
    toolEnv: Readonly<Record<string, string | undefined>>;
    forkSessionId: string;
    actor?: TurnActor;
  }) => Promise<Record<string, string | undefined>>;
  routes: Hono;
  tools: (context: SessionToolContext) => Promise<RomeTool[]>;
}

export function commitCredit(deps: CommitCreditDeps): CommitCredit {
  const identities = new ChatGitIdentities(deps.root);
  try {
    identities.prepare();
    identities.prune(IDLE_CHAT_GIT_MS);
  } catch (error) {
    // Each chat tries again, and a turn whose author cannot be written fails:
    // a member's commit never falls back to the guardian's identity.
    log.warn("could not make the chats' git config folder", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  // A Rome that stays up for months still drops the folders of one-off runs.
  setInterval(() => {
    try {
      identities.prune(IDLE_CHAT_GIT_MS);
    } catch (error) {
      log.warn("could not prune the chats' git configs", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }, PRUNE_EVERY_MS).unref();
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
    // A config that cannot be made yet is still the chat's: the turn's
    // own write makes it, or fails the turn.
    gitConfigFor: (continuityKey: string) => {
      try {
        return identities.configFor(continuityKey);
      } catch (error) {
        log.warn("could not make a chat's git config yet", {
          error: error instanceof Error ? error.message : String(error),
        });
        return identities.configPath(continuityKey);
      }
    },
    turnActs: write,
    forkToolEnv: async ({ toolEnv, forkSessionId, actor }) => {
      const source = toolEnv.GIT_CONFIG_GLOBAL;
      if (!source || !identities.owns(source)) return { ...toolEnv };
      const author = await authorOf(actor, false).catch(
        (): CommitAuthor => ({ kind: "rome", why: "no_person" }),
      );
      // On a Rome with no members, a fork for whom its source names shares
      // the source's config: Codex runs a fork on the source's cached thread
      // only when their environments match. With members, the source's next
      // turn could act for someone else while the fork still runs.
      if (identities.names(source, author) && !(await deps.hasMembers().catch(() => true)))
        return { ...toolEnv };
      const config = identities.forkConfig(source, forkSessionId, author);
      return { ...toolEnv, GIT_CONFIG_GLOBAL: config };
    },
    routes: teamGitHubRoutes({
      cloud: deps.cloud,
      accounts: deps.accounts,
      choices: deps.choices,
      member: deps.member,
      requester: deps.requester,
      origin: deps.origin,
    }),
    async tools(context) {
      if (!(await deps.hasMembers().catch(() => false))) return [];
      return commitCreditTools({
        authorOf: async () =>
          named.get(identities.configPath(context.channelThreadKey)) ??
          authorOf(context.getTurnActor?.() as TurnActor | undefined, false),
        choices: deps.choices,
        participants: async () => {
          const turnId = context.getTurnId();
          return turnId ? deps.participants(context.sessionId, turnId) : [];
        },
        loginOf: async (id) => (await deps.accounts.of(id))?.login ?? null,
        nameOf: deps.nameOf,
        origin: deps.origin,
        widgets: context.widgets,
        threadContext: context.getThreadContext,
      });
    },
  };
}

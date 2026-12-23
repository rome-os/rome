// The dashboard's routes for the GitHub row of Settings → Team: each member
// shows which GitHub account is theirs, so that the commits Rome's agent makes
// for them name them as the author, removes it, or says their name never goes
// on commits. Only the signed-in person's own browser changes their own row.
// Rule:
// docs/adrs/commit-author-follows-who-asked.md.

import { type Context, Hono } from "hono";
import { isSameOriginMutationRequest } from "../lib/mutation-origin.js";
import { createLogger } from "../logger.js";
import type { CommitCreditChoices } from "./choices.js";
import type { GitHubAccount, GitHubAccounts } from "./github-accounts.js";
import { type GitHubLinkCloud, GitHubLinkRefused } from "./rome-cloud.js";

const log = createLogger("commit-credit");

/** Where Settings → Team is, which the browser goes back to with what came of a link. */
export const TEAM_SETTINGS_PATH = "/settings/team";

/** How the person's commits are signed now: with their GitHub account; by
 *  Rome, asking first, as they never chose or took their account away; or by
 *  Rome, as they said never. */
export type CommitCreditChoice = "github" | "removed" | "declined" | "undecided";

export interface TeamGitHubRoutesDeps {
  cloud: GitHubLinkCloud;
  accounts: GitHubAccounts;
  choices: CommitCreditChoices;
  /** The person this request runs for, when their own signed-in browser made
   *  it and they are a member, not the guardian; null otherwise. */
  member: () => Promise<string | null>;
  /** The Rome Cloud account of the person this request runs for, when they have one. */
  requester: () => Promise<string | undefined>;
  /** This Rome's own origin, which another person's browser can open, or null. */
  origin: () => string | null;
  /** Told when a member's account lands, with the request that brought them
   *  back, so a chat card that waits on it is answered. It reads the
   *  request's headers before it first waits. */
  linkedBack?: (personId: string, request: Request, env: unknown) => Promise<void>;
}

/** GitHub's page, through Rome Cloud, where member `personId` shows which
 *  account is theirs: Settings → Team's Link and the chat card's. */
export async function startGitHubLink(
  deps: Pick<TeamGitHubRoutesDeps, "cloud" | "requester" | "origin">,
  personId: string,
): Promise<{ url: string } | { error: string; code: string; status: 409 | 502 }> {
  const returnTo = deps.origin();
  if (!returnTo) {
    return {
      error: "This Rome has no address another browser can open.",
      code: "no_origin",
      status: 409,
    };
  }
  try {
    const byAccountId = await deps.requester();
    const url = await deps.cloud.linkUrl({
      personId,
      returnTo,
      ...(byAccountId ? { byAccountId } : {}),
    });
    return { url };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
      code: error instanceof GitHubLinkRefused ? error.code : "failed",
      status: 502,
    };
  }
}

/** What the GitHub row shows the signed-in member. */
export interface TeamGitHubView {
  /** Whether this Rome can check a GitHub account: it is linked to Rome Cloud
   *  and has an address another browser can open. */
  available: boolean;
  choice: CommitCreditChoice;
  account: GitHubAccount | null;
}

function back(outcome: "linked" | "taken" | "failed" | "wrong_person"): string {
  return `${TEAM_SETTINGS_PATH}?github=${outcome}`;
}

export function teamGitHubRoutes(deps: TeamGitHubRoutesDeps): Hono {
  const app = new Hono();
  const base = "/team/github";

  const view = async (personId: string): Promise<TeamGitHubView> => {
    const [account, declined, removed] = await Promise.all([
      deps.accounts.of(personId),
      deps.choices.declined(personId),
      deps.choices.removed(personId),
    ]);
    return {
      available: deps.origin() !== null,
      choice: account ? "github" : declined ? "declined" : removed ? "removed" : "undecided",
      account,
    };
  };

  // The signed-in member's row. The guardian has none: their commits use this
  // Rome's own GitHub connection.
  app.get(base, async (c) => {
    const personId = await deps.member();
    if (!personId) return c.json({ member: false });
    return c.json({ member: true, ...(await view(personId)) });
  });

  // GitHub's page, through Rome Cloud, where the member shows which account is theirs.
  app.post(`${base}/link`, async (c) => {
    if (!isSameOriginMutationRequest(c.req.raw)) {
      return c.json({ error: "Cross-site requests are not allowed." }, 403);
    }
    const personId = await deps.member();
    if (!personId) return c.json({ error: "Ask from your own signed-in browser." }, 403);
    const started = await startGitHubLink(deps, personId);
    if ("url" in started) return c.json({ url: started.url });
    return c.json(
      started.status === 409
        ? { error: started.error }
        : { error: started.error, code: started.code },
      started.status,
    );
  });

  // Where Rome Cloud sends the browser back from GitHub. The result is read
  // with this Rome's own token, and counts only for the person who started it,
  // in their own browser.
  app.get(`${base}/return`, async (c) => {
    const result = c.req.query("result");
    const personId = await deps.member();
    if (!result || !personId) return c.redirect(back("failed"), 303);
    try {
      const read = await deps.cloud.read(result);
      if (read.personId !== personId) return c.redirect(back("wrong_person"), 303);
      const { personId: _personId, ...account } = read;
      const linked = await deps.accounts.linked(personId, account);
      if (linked !== "added") return c.redirect(back(linked === "taken" ? "taken" : "failed"), 303);
      await deps.choices.linked(personId);
      // The browser goes on to Settings while the chat goes on by itself.
      void deps.linkedBack?.(personId, c.req.raw, c.env).catch((error: unknown) => {
        log.warn("a chat card waiting on a GitHub link was not answered", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
      return c.redirect(back("linked"), 303);
    } catch (error) {
      log.warn("a GitHub account link could not be read", {
        error: error instanceof Error ? error.message : String(error),
      });
      return c.redirect(back("failed"), 303);
    }
  });

  const own = async (c: Context): Promise<string | Response> => {
    if (!isSameOriginMutationRequest(c.req.raw)) {
      return c.json({ error: "Cross-site requests are not allowed." }, 403);
    }
    return (await deps.member()) ?? c.json({ error: "Ask from your own signed-in browser." }, 403);
  };

  // The member takes their GitHub account away. Rome asks how to sign their
  // next commit, not now.
  app.post(`${base}/unlink`, async (c) => {
    const personId = await own(c);
    if (personId instanceof Response) return personId;
    if (await deps.accounts.unlinked(personId)) await deps.choices.markRemoved(personId);
    return c.json(await view(personId));
  });

  // The member says their name never goes on commits, and any GitHub account
  // they showed belongs to nobody here again.
  app.post(`${base}/decline`, async (c) => {
    const personId = await own(c);
    if (personId instanceof Response) return personId;
    await deps.accounts.unlinked(personId);
    await deps.choices.decline(personId);
    return c.json(await view(personId));
  });

  // The member takes their never back: Rome asks before their next commit.
  app.delete(`${base}/decline`, async (c) => {
    const personId = await own(c);
    if (personId instanceof Response) return personId;
    await deps.choices.undecline(personId);
    return c.json(await view(personId));
  });

  return app;
}

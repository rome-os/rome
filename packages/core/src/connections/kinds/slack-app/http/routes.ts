// The dashboard's routes for Settings → Team on Rome's own Slack app: each
// person's own Slack account in each workspace connected to this Rome. A
// person connects theirs on Slack's page through Rome Cloud, with no code.

import { Hono } from "hono";
import { isSameOriginMutationRequest } from "../../../../lib/mutation-origin.js";
import { slackAppAccountId } from "../descriptor.js";
import { RomeCloudUnavailable, SlackRefused } from "../errors.js";
import type { SlackAppCloud } from "../rome-cloud.js";
import { runSlackEffect } from "../run.js";

/** A Slack account someone connected, with the name and avatar it showed. */
export interface SlackAccountSeen {
  userId: string;
  name: string | null;
  avatarUrl: string | null;
}

export interface SlackAppRoutesDeps {
  cloud: Pick<SlackAppCloud, "workspaces" | "accountLinkUrl">;
  /** The workspaces with a connection on this Rome, by team id. Rome Cloud can
   *  hold more: one approved after its setup ended has none. */
  connected: () => Promise<ReadonlySet<unknown>>;
  /** Whether someone trusts the installation. Trust lives outside
   *  Connections, so this comes in. */
  isTrusted: (installationId: string) => Promise<boolean>;
  /** The Rome Cloud account of the person this request runs for, when they
   *  have one. Rome Cloud lets only that account finish. */
  requester: () => Promise<string | undefined>;
  /** The id of the person this request runs for, when their own signed-in
   *  browser made it; null otherwise. */
  person: () => Promise<string | null>;
  /** The Slack accounts people connected. Whose an account is lives outside
   *  Connections, so these come in. */
  accounts: {
    of(personId: string, teamId: string): Promise<SlackAccountSeen | null>;
    /** The account in the workspace of each member who connected one, by email. */
    teamNames(teamId: string): Promise<Record<string, SlackAccountSeen>>;
    /** The guardian's account in the workspace, or null. */
    guardian(teamId: string): Promise<SlackAccountSeen | null>;
    unlinked(personId: string, teamId: string): Promise<boolean>;
  };
}

const TEAM_ID = /^[A-Z0-9]{1,32}$/;

function refusal(error: unknown) {
  return {
    body: {
      error: error instanceof Error ? error.message : String(error),
      code:
        error instanceof SlackRefused || error instanceof RomeCloudUnavailable
          ? error.code
          : "failed",
    },
    status: 502 as const,
  };
}

export function slackAppRoutes(deps: SlackAppRoutesDeps): Hono {
  const app = new Hono();
  const base = "/connections/slack-app";

  // The workspaces connected to this Rome, each with the account its
  // connection reaches, its installation and whether someone trusts it, and in
  // each the signed-in person's own Slack account and those of the guardian and
  // the members, which no one but each person can change. No workspaces while Rome Cloud cannot say. A workspace
  // whose installation Rome Cloud did not name is trusted by nobody.
  app.get(`${base}/team`, async (c) => {
    const connected = await deps.connected();
    if (connected.size === 0) return c.json({ workspaces: [] });
    const [personId, held] = await Promise.all([
      deps.person(),
      runSlackEffect(deps.cloud.workspaces()).catch(() => []),
    ]);
    const workspaces = await Promise.all(
      held
        .filter(({ teamId }) => connected.has(teamId))
        .map(async ({ teamId, teamName, botUserId, installationId }) => {
          const [you, members, guardian, trusted] = await Promise.all([
            personId ? deps.accounts.of(personId, teamId) : null,
            deps.accounts.teamNames(teamId),
            deps.accounts.guardian(teamId),
            installationId ? deps.isTrusted(installationId) : false,
          ]);
          return {
            teamId,
            teamName,
            accountId: slackAppAccountId({ teamId, botUserId }),
            installationId: installationId ?? null,
            trusted,
            you,
            guardian,
            members,
          };
        }),
    );
    return c.json({ workspaces });
  });

  // The link with which the signed-in person connects their own Slack account
  // in one workspace connected to this Rome.
  app.post(`${base}/account-link`, async (c) => {
    if (!isSameOriginMutationRequest(c.req.raw)) {
      return c.json({ error: "Cross-site requests are not allowed." }, 403);
    }
    const personId = await deps.person();
    if (!personId) return c.json({ error: "Ask from your own signed-in browser." }, 403);
    const body = (await c.req.json().catch(() => null)) as { teamId?: unknown } | null;
    const teamId = body?.teamId;
    if (typeof teamId !== "string" || !(await deps.connected()).has(teamId)) {
      return c.json({ error: "Unknown workspace." }, 400);
    }
    try {
      const byAccountId = await deps.requester();
      return c.json({
        url: await runSlackEffect(
          deps.cloud.accountLinkUrl({
            personId,
            teamId,
            ...(byAccountId ? { byAccountId } : {}),
          }),
        ),
      });
    } catch (error) {
      const { body: answer, status } = refusal(error);
      return c.json(answer, status);
    }
  });

  // Disconnects the signed-in person's Slack account in one workspace: it
  // belongs to nobody here.
  app.delete(`${base}/account/:teamId`, async (c) => {
    if (!isSameOriginMutationRequest(c.req.raw)) {
      return c.json({ error: "Cross-site requests are not allowed." }, 403);
    }
    const personId = await deps.person();
    if (!personId) return c.json({ error: "Ask from your own signed-in browser." }, 403);
    const teamId = c.req.param("teamId");
    if (!TEAM_ID.test(teamId)) return c.json({ error: "Unknown workspace." }, 400);
    return c.json({ removed: await deps.accounts.unlinked(personId, teamId) });
  });

  return app;
}

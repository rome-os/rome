import {
  DASHBOARD_ACCESS_MAX_EMAIL_LENGTH,
  DASHBOARD_ACCESS_MAX_EMAILS,
  checkDashboardAccessLimits,
  type TeamGuardian,
} from "@rome/api-types/dashboard-access";
import { Hono } from "hono";
import {
  listMembers,
  memberContext,
  ROME_CLOUD_EMAIL_PLATFORM,
} from "../../access/application/members.js";
import {
  normalizeDashboardAccessConfig,
  type DashboardAccessConfig,
} from "../../access/dashboard-access-config.js";
import { inviteView } from "../../access/team-invites.js";
import { guardianAuth } from "../../db/schema.js";
import type { ApiDeps } from "../deps.js";

/** The guardian with their Settings name and Rome Cloud email and picture. */
async function teamGuardian(deps: ApiDeps): Promise<TeamGuardian | null> {
  const [seat] = await deps.db
    .select({ email: guardianAuth.email, avatarUrl: guardianAuth.avatarUrl })
    .from(guardianAuth)
    .limit(1);
  if (!seat) return null;
  const name = await deps.settingsRepo.get("guardianName");
  return {
    name: typeof name === "string" && name ? name : null,
    email: seat.email ?? null,
    avatarUrl: seat.avatarUrl ?? null,
  };
}

/** Each member's Rome Cloud picture, by the email they sign in with. */
async function memberAvatars(deps: ApiDeps): Promise<Record<string, string>> {
  const avatars: Record<string, string> = {};
  for (const { person, role, accounts } of await listMembers(memberContext(deps.db))) {
    if (role !== "member" || !person.avatarUrl) continue;
    for (const account of accounts) {
      if (account.platform === ROME_CLOUD_EMAIL_PLATFORM)
        avatars[account.accountId] = person.avatarUrl;
    }
  }
  return avatars;
}

export function dashboardAccessRoutes(deps: ApiDeps): Hono {
  const app = new Hono();

  // The members' emails, which of them have signed in, the invite links that
  // still work, and the guardian's and members' names and pictures.
  app.get("/dashboard-access", async (c) => {
    const config: DashboardAccessConfig = {
      cloudEmailAccess: await deps.dashboardAccessStore.shownEmails(),
    };
    const invites = await deps.dashboardAccessStore.invites(Date.now());
    return c.json({
      ...config,
      joined: await deps.dashboardAccessStore.joinedEmails(),
      invites: invites.map(inviteView),
      guardian: await teamGuardian(deps),
      avatars: await memberAvatars(deps),
    });
  });

  app.put("/dashboard-access", async (c) => {
    const body = await c.req.json().catch(() => null);
    const raw = (body as { cloudEmailAccess?: unknown } | null)?.cloudEmailAccess;
    const limitError = Array.isArray(raw) ? checkDashboardAccessLimits(raw) : null;
    if (limitError) {
      return c.json(
        {
          error: limitError,
          limit:
            limitError === "too_many_emails"
              ? DASHBOARD_ACCESS_MAX_EMAILS
              : DASHBOARD_ACCESS_MAX_EMAIL_LENGTH,
        },
        400,
      );
    }
    const config: DashboardAccessConfig = normalizeDashboardAccessConfig(body);

    // A save that cannot be written changes nothing and fails the request
    // before the snapshot or Rome Cloud hears of the list.
    const saved = await deps.dashboardAccessStore.save(config);
    await deps.dashboardAccessState.load(deps.db);
    // The sync drops a revision older than one it already holds, so two saves
    // that finish out of order still send the newer list.
    deps.visitorAllowListSync.push(saved);

    return c.json({ ok: true });
  });

  // Removes one member. The Team page uses it instead of the whole-list PUT,
  // so a person who joined through a link after the page loaded stays.
  app.delete("/team/members/:email", async (c) => {
    const saved = await deps.dashboardAccessStore.removeMember(c.req.param("email"));
    await deps.dashboardAccessState.load(deps.db);
    deps.visitorAllowListSync.push(saved);
    return c.json({ ok: true });
  });

  return app;
}

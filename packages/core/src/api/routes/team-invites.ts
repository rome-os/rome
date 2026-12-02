import { Hono, type Context } from "hono";
import { enteredPerson } from "../../access/require-entry.js";
import {
  inviteEmail,
  type InviteMailOutcome,
  inviteView,
  invitePath,
  newInvite,
  RESEND_COOLDOWN_MS,
  type StoredInvite,
} from "../../access/team-invites.js";
import { normalizeVisitorEmail } from "../../access/visitor-email.js";
import { getConfiguredInstanceOrigin } from "../../instance/rome-cloud-origin.js";
import { isLoopbackHostname } from "@rome-os/libs/net";
import type { ApiDeps } from "../deps.js";

// Invite links: the team makes one, copies it, or has this Rome email it from
// its own mailbox. Who signs in through a link joins (visitor-auth.ts).

/** The public address of this Rome, or null when it has none that another person can open. */
function publicOrigin(): string | null {
  const origin = getConfiguredInstanceOrigin();
  if (!origin) return null;
  try {
    return isLoopbackHostname(new URL(origin).hostname) ? null : origin;
  } catch {
    return null;
  }
}

/** The link's full address, or null when this Rome has no public one. */
function inviteUrl(invite: StoredInvite): string | null {
  const origin = publicOrigin();
  return origin ? new URL(invitePath(invite.token), origin).toString() : null;
}

/** The email's request body field: absent, or one email address. Undefined for a malformed one. */
function readEmail(body: unknown): string | null | undefined {
  const raw = (body as { email?: unknown } | null)?.email;
  if (raw === undefined || raw === null || raw === "") return null;
  return normalizeVisitorEmail(raw) ?? undefined;
}

export function teamInvitesRoutes(deps: ApiDeps): Hono {
  const app = new Hono();

  // How the person making the link is named in the email.
  async function inviterName(c: Context): Promise<string | null> {
    const actor = enteredPerson(c);
    if (actor.kind === "visitor") return actor.email;
    const guardian = await deps.guardianPerson().catch(() => null);
    return guardian?.name?.trim() || actor.email || null;
  }

  // Emails the link to `to` from this Rome's own mailbox and records it.
  async function emailInvite(invite: StoredInvite, to: string): Promise<InviteMailOutcome> {
    const url = inviteUrl(invite);
    if (!url || !deps.teamInviteDelivery) return "unavailable";
    const outcome = await deps.teamInviteDelivery.email({
      to,
      ...inviteEmail({ inviter: invite.inviter, url, expiresAt: invite.expiresAt }),
    });
    if (outcome === "sent") {
      await deps.dashboardAccessStore.updateInvite(invite.id, Date.now(), (current) => ({
        ...current,
        sentTo: to,
      }));
    }
    return outcome;
  }

  function answer(invite: StoredInvite, email?: InviteMailOutcome) {
    return {
      invite: inviteView(invite),
      url: inviteUrl(invite),
      ...(email ? { email } : {}),
    };
  }

  app.post("/team/invites", async (c) => {
    const body = await c.req.json().catch(() => null);
    const email = readEmail(body);
    if (email === undefined) return c.json({ error: "invalid_email" }, 400);
    const now = Date.now();
    const invite = { ...newInvite(await inviterName(c), now), sentAt: email ? now : null };
    if (!(await deps.dashboardAccessStore.addInvite(invite, now))) {
      return c.json({ error: "too_many_invites" }, 409);
    }
    if (!email) return c.json(answer(invite), 201);
    const outcome = await emailInvite(invite, email);
    return c.json(answer({ ...invite, sentTo: outcome === "sent" ? email : null }, outcome), 201);
  });

  app.post("/team/invites/:id/resend", async (c) => {
    const now = Date.now();
    const resend = { cooling: false };
    const invite = await deps.dashboardAccessStore.updateInvite(
      c.req.param("id"),
      now,
      (current) => {
        if (current.sentAt !== null && now - current.sentAt < RESEND_COOLDOWN_MS) {
          resend.cooling = true;
          return current;
        }
        return { ...current, sentAt: now };
      },
    );
    if (!invite?.sentTo) return c.json({ error: "not_found" }, 404);
    if (resend.cooling) return c.json({ error: "resend_cooldown" }, 429);
    return c.json(answer(invite, await emailInvite(invite, invite.sentTo)));
  });

  app.delete("/team/invites/:id", async (c) => {
    const removed = await deps.dashboardAccessStore.removeInvite(c.req.param("id"), Date.now());
    return removed ? c.json({ ok: true }) : c.json({ error: "not_found" }, 404);
  });

  return app;
}

import { Hono } from "hono";
import { enteredPerson } from "../../access/require-entry.js";
import {
  inviteEmail,
  inviterName,
  type InviteMailOutcome,
  inviteUrl,
  inviteView,
  newInvite,
  RESEND_COOLDOWN_MS,
  type StoredInvite,
} from "../../access/team-invites.js";
import { normalizeVisitorEmail } from "../../access/visitor-email.js";
import type { ApiDeps } from "../deps.js";

// Invite links: the team makes one, copies it, or has this Rome email it from
// its own mailbox. Who signs in through a link joins (visitor-auth.ts).

/** The email's request body field: absent, or one email address. Undefined for a malformed one. */
function readEmail(body: unknown): string | null | undefined {
  const raw = (body as { email?: unknown } | null)?.email;
  if (raw === undefined || raw === null || raw === "") return null;
  return normalizeVisitorEmail(raw) ?? undefined;
}

export function teamInvitesRoutes(deps: ApiDeps): Hono {
  const app = new Hono();

  // Emails the link to `to` from this Rome's own mailbox and records it: the
  // address it reached, or the one it did not, so the team can retry it.
  async function emailInvite(invite: StoredInvite, to: string): Promise<InviteMailOutcome> {
    const url = inviteUrl(invite);
    if (!url || !deps.teamInviteDelivery) return "unavailable";
    const outcome = await deps.teamInviteDelivery.email({
      to,
      ...inviteEmail({ inviter: invite.inviter, url, expiresAt: invite.expiresAt }),
    });
    if (outcome === "sent" || outcome === "failed") {
      await deps.dashboardAccessStore.updateInvite(invite.id, Date.now(), (current) =>
        outcome === "sent"
          ? { ...current, sentTo: to, failedTo: null }
          : { ...current, failedTo: to },
      );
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
    const invite = {
      ...newInvite(await inviterName(enteredPerson(c), deps.guardianPerson), now),
      failedTo: email ?? null,
      sentAt: email ? now : null,
    };
    if (!(await deps.dashboardAccessStore.addInvite(invite, now))) {
      return c.json({ error: "too_many_invites" }, 409);
    }
    if (!email) return c.json(answer(invite), 201);
    const outcome = await emailInvite(invite, email);
    if (outcome !== "sent") {
      // Nothing went out, so a retry need not wait for the cooldown.
      await deps.dashboardAccessStore.updateInvite(invite.id, Date.now(), (current) =>
        current.sentAt === now ? { ...current, sentAt: null } : current,
      );
    }
    return c.json(
      answer(
        {
          ...invite,
          sentTo: outcome === "sent" ? email : null,
          failedTo: outcome === "sent" ? null : email,
        },
        outcome,
      ),
      201,
    );
  });

  // Emails the link again: to the address its last email did not reach, else
  // to the one it reached. The cooldown counts from the last email that went
  // out: a failed send gives back the time it claimed, so the inviter can try
  // again at once.
  app.post("/team/invites/:id/resend", async (c) => {
    const id = c.req.param("id");
    const now = Date.now();
    const claim = {
      refusal: null as "not_found" | "resend_cooldown" | null,
      before: null as number | null,
    };
    const invite = await deps.dashboardAccessStore.updateInvite(id, now, (current) => {
      if (!(current.failedTo ?? current.sentTo)) claim.refusal = "not_found";
      else if (current.sentAt !== null && now - current.sentAt < RESEND_COOLDOWN_MS) {
        claim.refusal = "resend_cooldown";
      }
      if (claim.refusal) return current;
      claim.before = current.sentAt;
      return { ...current, sentAt: now };
    });
    const to = invite?.failedTo ?? invite?.sentTo;
    if (!invite || !to || claim.refusal === "not_found") return c.json({ error: "not_found" }, 404);
    if (claim.refusal === "resend_cooldown") return c.json({ error: "resend_cooldown" }, 429);
    const outcome = await emailInvite(invite, to);
    if (outcome !== "sent") {
      await deps.dashboardAccessStore.updateInvite(id, Date.now(), (current) =>
        current.sentAt === now ? { ...current, sentAt: claim.before } : current,
      );
    }
    return c.json(answer(invite, outcome));
  });

  app.delete("/team/invites/:id", async (c) => {
    const removed = await deps.dashboardAccessStore.removeInvite(c.req.param("id"), Date.now());
    return removed ? c.json({ ok: true }) : c.json({ error: "not_found" }, 404);
  });

  return app;
}

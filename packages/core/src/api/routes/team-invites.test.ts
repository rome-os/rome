import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { Hono } from "hono";
import { runWithSessionActor, type SessionActor } from "../../access/session-actor.js";
import { MAX_PENDING_INVITES, RESEND_COOLDOWN_MS } from "../../access/team-invites.js";
import type { TeamInviteDelivery } from "../../access/team-invites.js";
import { buildTestDeps, createTestDb, type TestDb } from "../../test/helpers.js";
import { entryStep } from "../../test/entry-step.js";
import type { ApiDeps } from "../deps.js";
import type { TeamInvite } from "@rome/api-types/dashboard-access";
import { dashboardAccessRoutes } from "./dashboard-access.js";
import { teamInvitesRoutes } from "./team-invites.js";

interface Answer {
  invite: TeamInvite;
  url: string | null;
  email?: string;
  error?: string;
}

const guardian: SessionActor = { kind: "guardian", userId: "owner", via: "cookie" };
const member: SessionActor = { kind: "visitor", accountId: "acct-ada", email: "ada@example.com" };

describe("Team invites API", () => {
  let testDb: TestDb;
  let deps: ApiDeps;
  let sent: { to: string; subject: string; text: string }[];
  let outcome: Awaited<ReturnType<TeamInviteDelivery["email"]>>;
  const savedOrigin = process.env.PANTHEON_INSTANCE_ORIGIN;

  beforeEach(async () => {
    testDb = createTestDb();
    sent = [];
    outcome = "sent";
    process.env.PANTHEON_INSTANCE_ORIGIN = "https://team.example";
    deps = {
      ...(await buildTestDeps(testDb.db)),
      guardianPerson: async () => ({ id: "p-owner", name: "Ray", avatarUrl: null }),
      teamInviteDelivery: {
        email: async (mail) => {
          sent.push(mail);
          return outcome;
        },
        joined: async () => {},
      },
    };
  });

  afterEach(() => {
    testDb.close();
    if (savedOrigin === undefined) delete process.env.PANTHEON_INSTANCE_ORIGIN;
    else process.env.PANTHEON_INSTANCE_ORIGIN = savedOrigin;
  });

  function appFor(actor: SessionActor, team: string[] = []): Hono {
    const app = new Hono();
    app.use("*", (_c, next) => runWithSessionActor(actor, next), entryStep(team));
    app.route("/", teamInvitesRoutes(deps));
    app.route("/", dashboardAccessRoutes(deps));
    return app;
  }

  async function create(app: Hono, body: unknown = {}) {
    const res = await app.request("/team/invites", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Answer };
  }

  it("makes a link without an email and lists it", async () => {
    const app = appFor(guardian);
    const made = await create(app);

    expect(made.status).toBe(201);
    expect(made.body.email).toBeUndefined();
    expect(made.body.url).toBe(`https://team.example${made.body.invite.path}`);
    expect(made.body.invite.path).toMatch(/^\/join\/[A-Za-z0-9_-]{43}$/);
    expect(sent).toEqual([]);

    const listed = await (await app.request("/dashboard-access")).json();
    expect(listed.invites).toEqual([made.body.invite]);
  });

  it("emails the link in English from the guardian's name, and records where it went", async () => {
    const app = appFor(guardian);
    const made = await create(app, { email: "Lin@Example.com" });

    expect(made.body.email).toBe("sent");
    expect(made.body.invite.sentTo).toBe("lin@example.com");
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("lin@example.com");
    expect(sent[0].subject).toBe("Ray invited you to their Rome");
    expect(sent[0].text).toContain(made.body.url);

    const listed = await (await app.request("/dashboard-access")).json();
    expect(listed.invites[0].sentTo).toBe("lin@example.com");
  });

  it("names a member who invites by their email", async () => {
    await create(appFor(member, ["ada@example.com"]), { email: "lin@example.com" });
    expect(sent[0].subject).toBe("ada@example.com invited you to their Rome");
  });

  it("keeps the link when the email fails, and does not mark it sent", async () => {
    outcome = "failed";
    const app = appFor(guardian);
    const made = await create(app, { email: "lin@example.com" });

    expect(made.status).toBe(201);
    expect(made.body.email).toBe("failed");
    expect(made.body.invite.sentTo).toBeNull();
    const listed = await (await app.request("/dashboard-access")).json();
    expect(listed.invites).toHaveLength(1);
  });

  it("remembers the address a failed email did not reach, and retries it at once", async () => {
    outcome = "failed";
    const app = appFor(guardian);
    const made = await create(app, { email: "lin@example.com" });
    expect(made.body.invite.undeliveredTo).toBe("lin@example.com");
    let listed = await (await app.request("/dashboard-access")).json();
    expect(listed.invites[0]).toMatchObject({ sentTo: null, undeliveredTo: "lin@example.com" });

    // Nothing went out, so the retry need not wait a minute.
    outcome = "sent";
    const retry = await app.request(`/team/invites/${made.body.invite.id}/resend`, {
      method: "POST",
    });
    expect(retry.status).toBe(200);
    expect((await retry.json()).email).toBe("sent");
    expect(sent.map((mail) => mail.to)).toEqual(["lin@example.com", "lin@example.com"]);
    listed = await (await app.request("/dashboard-access")).json();
    expect(listed.invites[0]).toMatchObject({ sentTo: "lin@example.com", undeliveredTo: null });
  });

  it("keeps the invited email independent of the delivery record", async () => {
    const store = deps.dashboardAccessStore;
    await create(appFor(guardian), { email: "lin@example.com" });
    const [invite] = await store.invites(Date.now());
    await store.updateInvite(invite.id, Date.now(), (current) => ({
      ...current,
      sentTo: "other@example.com",
    }));
    expect(await store.redeemInvite({ by: "email" }, "other@example.com", Date.now())).toBeNull();
    expect(await store.redeemInvite({ by: "email" }, "lin@example.com", Date.now())).not.toBeNull();
  });

  it("does not email from a Rome with no public address", async () => {
    delete process.env.PANTHEON_INSTANCE_ORIGIN;
    const made = await create(appFor(guardian), { email: "lin@example.com" });
    expect(made.body.email).toBe("unavailable");
    expect(made.body.invite.invitedEmail).toBe("lin@example.com");
    expect(made.body.invite.undeliveredTo).toBeNull();
    expect(made.body.url).toBeNull();
    expect(sent).toEqual([]);
  });

  it("refuses a malformed email", async () => {
    const made = await create(appFor(guardian), { email: "not-an-email" });
    expect(made.status).toBe(400);
    expect(made.body).toEqual({ error: "invalid_email" });
  });

  it(`keeps at most ${MAX_PENDING_INVITES} links waiting`, async () => {
    const app = appFor(guardian);
    for (let i = 0; i < MAX_PENDING_INVITES; i++) expect((await create(app)).status).toBe(201);
    const refused = await create(app);
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({ error: "too_many_invites" });
  });

  it("resends an emailed link once a minute at most", async () => {
    const app = appFor(guardian);
    const made = await create(app, { email: "lin@example.com" });
    const resend = () =>
      app.request(`/team/invites/${made.body.invite.id}/resend`, { method: "POST" });

    const early = await resend();
    expect(early.status).toBe(429);
    expect(sent).toHaveLength(1);

    await deps.dashboardAccessStore.updateInvite(made.body.invite.id, Date.now(), (invite) => ({
      ...invite,
      sentAt: Date.now() - RESEND_COOLDOWN_MS - 1,
    }));
    const later = await resend();
    expect(later.status).toBe(200);
    expect((await later.json()).email).toBe("sent");
    expect(sent).toHaveLength(2);
    expect(sent[1].text).toContain(made.body.url);
  });

  it("revokes a link", async () => {
    const app = appFor(guardian);
    const made = await create(app);
    const del = await app.request(`/team/invites/${made.body.invite.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    const again = await app.request(`/team/invites/${made.body.invite.id}`, { method: "DELETE" });
    expect(again.status).toBe(404);
    const listed = await (await app.request("/dashboard-access")).json();
    expect(listed.invites).toEqual([]);
  });

  it("drops expired links from the list", async () => {
    const app = appFor(guardian);
    const made = await create(app);
    await deps.dashboardAccessStore.updateInvite(made.body.invite.id, Date.now(), (invite) => ({
      ...invite,
      expiresAt: Date.now() - 1,
    }));
    const listed = await (await app.request("/dashboard-access")).json();
    expect(listed.invites).toEqual([]);
  });

  it("refuses someone not on the team", async () => {
    const outsider: SessionActor = { kind: "visitor", accountId: "acct-x", email: "x@example.com" };
    const res = await appFor(outsider, ["ada@example.com"]).request("/team/invites", {
      method: "POST",
    });
    expect(res.status).toBe(403);
  });

  const tokenOf = (invite: TeamInvite) => invite.path.replace("/join/", "");

  it("lists each link with its public address", async () => {
    const app = appFor(guardian);
    const made = await create(app);
    const listed = await (await app.request("/dashboard-access")).json();
    expect(listed.invites[0].url).toBe(`https://team.example${made.body.invite.path}`);
  });

  it("removes only the chosen member, keeping someone who joined since the page loaded", async () => {
    const app = appFor(guardian);
    await deps.dashboardAccessStore.save({ cloudEmailAccess: ["ada@example.com"] });
    const made = await create(app);
    // Lin joins through the link after the Team page read [ada].
    expect(
      await deps.dashboardAccessStore.redeemInvite(
        tokenOf(made.body.invite),
        "lin@example.com",
        Date.now(),
      ),
    ).not.toBeNull();

    const res = await app.request(`/team/members/${encodeURIComponent("ada@example.com")}`, {
      method: "DELETE",
    });

    expect(res.status).toBe(200);
    const listed = await (await app.request("/dashboard-access")).json();
    expect(listed.cloudEmailAccess).toEqual(["lin@example.com"]);
  });

  it("ends every pending link when a member is removed, so they cannot come back through one", async () => {
    const app = appFor(guardian);
    await deps.dashboardAccessStore.save({ cloudEmailAccess: ["ada@example.com"] });
    const made = await create(app);

    await app.request(`/team/members/${encodeURIComponent("ada@example.com")}`, {
      method: "DELETE",
    });

    expect(
      await deps.dashboardAccessStore.redeemInvite(
        tokenOf(made.body.invite),
        "ada@example.com",
        Date.now(),
      ),
    ).toBeNull();
    const listed = await (await app.request("/dashboard-access")).json();
    expect(listed.invites).toEqual([]);
  });

  it("keeps pending links when a save removes nobody", async () => {
    const app = appFor(guardian);
    await create(app);
    await deps.dashboardAccessStore.save({ cloudEmailAccess: ["ada@example.com"] });
    const listed = await (await app.request("/dashboard-access")).json();
    expect(listed.invites).toHaveLength(1);
  });

  it("lets the inviter retry at once after a resend failed", async () => {
    const app = appFor(guardian);
    const made = await create(app, { email: "lin@example.com" });
    await deps.dashboardAccessStore.updateInvite(made.body.invite.id, Date.now(), (invite) => ({
      ...invite,
      sentAt: Date.now() - RESEND_COOLDOWN_MS - 1,
    }));
    const resend = () =>
      app.request(`/team/invites/${made.body.invite.id}/resend`, { method: "POST" });

    outcome = "failed";
    expect((await (await resend()).json()).email).toBe("failed");
    outcome = "sent";
    const retry = await resend();
    expect(retry.status).toBe(200);
    expect((await retry.json()).email).toBe("sent");
  });

  it("does not resend a link that was never emailed", async () => {
    const app = appFor(guardian);
    const made = await create(app);
    const res = await app.request(`/team/invites/${made.body.invite.id}/resend`, {
      method: "POST",
    });
    expect(res.status).toBe(404);
    const [stored] = await deps.dashboardAccessStore.invites(Date.now());
    expect(stored.sentAt).toBeNull();
  });
});

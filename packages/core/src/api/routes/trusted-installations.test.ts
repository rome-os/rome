import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { Hono } from "hono";
import { createAccess } from "../../access/access.js";
import { runWithSessionActor, type SessionActor } from "../../access/session-actor.js";
import type { KindMount } from "../../connections/kind-mount.js";
import { createTestDb, type TestDb } from "../../test/db.js";
import { entryStep } from "../../test/entry-step.js";
import { communities, trustedInstallationsRoutes } from "./trusted-installations.js";

const guardian: SessionActor = { kind: "guardian", userId: "owner", via: "cookie" };
const member: SessionActor = { kind: "visitor", accountId: "acct-ada", email: "ada@example.com" };
const stranger: SessionActor = { kind: "visitor", accountId: "acct-x", email: "x@example.com" };

const SAME_ORIGIN = { "sec-fetch-site": "same-origin" };

const holding = (...ids: string[]): KindMount => ({
  descriptor: null,
  installations: async () => ids.map((id) => ({ id, name: `Place ${id}` })),
});
const unreachable: KindMount = {
  descriptor: null,
  installations: async () => {
    throw new Error("Rome Cloud is down");
  },
};

describe("trusting an installation from the dashboard", () => {
  let testDb: TestDb;

  beforeEach(() => {
    testDb = createTestDb();
  });

  afterEach(() => testDb.close());

  function appFor(actor: SessionActor, kinds: KindMount[]): Hono {
    const app = new Hono();
    app.use("*", (_c, next) => runWithSessionActor(actor, next), entryStep(["ada@example.com"]));
    app.route("/", trustedInstallationsRoutes({ db: testDb.db, connectionKinds: kinds }));
    return app;
  }

  const call = (app: Hono, method: "PUT" | "DELETE", id: string, headers = SAME_ORIGIN) =>
    app.request(`/access/trusted-installations/${id}`, { method, headers });

  it("lets a member trust an installation Rome is in", async () => {
    const app = appFor(member, [holding("inst-slack"), holding("inst-discord")]);

    const trusted = await call(app, "PUT", "inst-discord");

    expect(trusted.status).toBe(200);
    expect(await trusted.json()).toEqual({ installationId: "inst-discord", trusted: true });
    expect(await createAccess(testDb.db).trusted()).toEqual(["inst-discord"]);
  });

  it("refuses to trust an installation Rome is not in", async () => {
    const app = appFor(guardian, [holding("inst-slack")]);

    const answer = await call(app, "PUT", "inst-gone");

    expect(answer.status).toBe(404);
    expect(await createAccess(testDb.db).trusted()).toEqual([]);
  });

  it("trusts an installation one kind lists while another cannot say", async () => {
    const app = appFor(guardian, [unreachable, holding("inst-slack")]);

    expect((await call(app, "PUT", "inst-slack")).status).toBe(200);
    expect((await call(app, "PUT", "inst-other")).status).toBe(503);
    expect(await createAccess(testDb.db).trusted()).toEqual(["inst-slack"]);
  });

  it("stops trusting any id, also one of an installation Rome left", async () => {
    await createAccess(testDb.db).trust("inst-gone");
    const app = appFor(member, [holding()]);

    const answer = await call(app, "DELETE", "inst-gone");

    expect(await answer.json()).toEqual({ installationId: "inst-gone", trusted: false });
    expect(await createAccess(testDb.db).isTrusted("inst-gone")).toBe(false);
  });

  it("refuses someone without a role, a cross-site request and a malformed id", async () => {
    expect((await call(appFor(stranger, [holding("inst-1")]), "PUT", "inst-1")).status).toBe(403);
    const app = appFor(guardian, [holding("inst-1")]);
    const crossSite = { "sec-fetch-site": "cross-site", origin: "https://evil.example" };
    expect((await call(app, "PUT", "inst-1", crossSite)).status).toBe(403);
    expect((await call(app, "DELETE", "inst-1", crossSite)).status).toBe(403);
    expect((await call(app, "PUT", "inst%201")).status).toBe(400);
    expect(await createAccess(testDb.db).trusted()).toEqual([]);
  });
});

describe("listing the communities Rome is in", () => {
  let testDb: TestDb;

  beforeEach(() => {
    testDb = createTestDb();
  });

  afterEach(() => testDb.close());

  it("names each installation every kind lists, with whether it is trusted", async () => {
    const access = createAccess(testDb.db);
    await access.trust("inst-discord");
    await access.trust("inst-gone");

    const listed = await communities({
      db: testDb.db,
      connectionKinds: [holding("inst-slack"), { descriptor: null }, holding("inst-discord")],
    });

    expect(listed).toEqual({
      communities: [
        { installationId: "inst-slack", name: "Place inst-slack", trusted: false },
        { installationId: "inst-discord", name: "Place inst-discord", trusted: true },
      ],
      complete: true,
    });
  });

  it("lists what the kinds that answered list, marked incomplete, when a kind cannot say", async () => {
    const listed = await communities({
      db: testDb.db,
      connectionKinds: [holding("inst-slack"), unreachable],
    });

    expect(listed).toEqual({
      communities: [{ installationId: "inst-slack", name: "Place inst-slack", trusted: false }],
      complete: false,
    });
  });
});

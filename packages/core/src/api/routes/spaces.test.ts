import type { Account } from "@rome-os/app-runtime";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { Hono } from "hono";
import { runWithSessionActor, type SessionActor } from "../../access/session-actor.js";
import { createTestDb, type TestDb } from "../../test/db.js";
import { entryStep } from "../../test/entry-step.js";
import { fakeRegistry, messagingOver } from "../../test/fake-connections.js";
import { spacesRoutes } from "./spaces.js";

const guardian: SessionActor = { kind: "guardian", userId: "owner", via: "cookie" };
const member: SessionActor = { kind: "visitor", accountId: "acct-ada", email: "ada@example.com" };
const stranger: SessionActor = { kind: "visitor", accountId: "acct-x", email: "x@example.com" };

const BOT: Account = { platform: "divided", id: "bot" };
const lab = { account: BOT, id: "lab" };

describe("where Rome listens, from the dashboard", () => {
  let testDb: TestDb;
  let signedIn: boolean;

  beforeEach(() => {
    testDb = createTestDb();
    signedIn = true;
  });

  afterEach(() => testDb.close());

  function appFor(actor: SessionActor): Hono {
    const registry = fakeRegistry([
      {
        id: "c1",
        connectionKind: "divided",
        link: "own_account",
        client: {
          send: async () => ({ messageId: "sent" }),
          spaces: {
            list: async () => [
              { id: "lab", name: "Lab" },
              { id: "hikes", name: "Hikes" },
            ],
          },
        },
        works: () => signedIn,
      },
    ]);
    const app = new Hono();
    app.use("*", (_c, next) => runWithSessionActor(actor, next), entryStep(["ada@example.com"]));
    app.route("/", spacesRoutes({ messaging: messagingOver(registry, () => BOT, testDb.db) }));
    return app;
  }

  const read = async (app: Hono) => (await app.request("/spaces")).json();
  const change = (app: Hono, body: unknown, site = "same-origin") =>
    app.request("/spaces", {
      method: "PATCH",
      headers: { "content-type": "application/json", "sec-fetch-site": site },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  it("lets a member turn a space off and on again", async () => {
    const app = appFor(member);

    const off = await change(app, { ...lab, listening: false });

    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ ...lab, listening: false });
    expect(await read(app)).toEqual({
      spaces: [
        { account: BOT, id: "lab", name: "Lab", listening: false },
        { account: BOT, id: "hikes", name: "Hikes", listening: true },
      ],
      complete: true,
    });

    expect((await change(app, { ...lab, listening: true })).status).toBe(200);
    expect((await read(app)).spaces[0].listening).toBe(true);
  });

  it("turns a space off while the account needs a new sign-in, and lists it", async () => {
    signedIn = false;
    const app = appFor(guardian);

    expect((await change(app, { ...lab, listening: false })).status).toBe(200);
    expect(await read(app)).toMatchObject({
      spaces: [{ id: "lab", listening: false }],
      complete: false,
    });
  });

  it("answers 404 for a space that none of Rome's accounts can have", async () => {
    const elsewhere = { account: { platform: "divided", id: "other" }, id: "lab" };

    const answer = await change(appFor(guardian), { ...elsewhere, listening: false });

    expect(answer.status).toBe(404);
  });

  it("changes nothing for a body it cannot read, another site, or someone without a role", async () => {
    const app = appFor(guardian);
    const off = { ...lab, listening: false };

    for (const body of [
      "not json",
      lab,
      { ...off, id: "" },
      { ...off, id: "x".repeat(257) },
      { ...off, listening: "no" },
      { id: "lab", listening: false },
    ]) {
      expect((await change(app, body)).status).toBe(400);
    }
    expect((await change(app, off, "cross-site")).status).toBe(403);
    expect((await change(appFor(stranger), off)).status).toBe(403);
    expect((await appFor(stranger).request("/spaces")).status).toBe(403);

    expect((await read(app)).spaces[0].listening).toBe(true);
  });
});

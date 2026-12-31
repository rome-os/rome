// What a person can do with an account of any service, and what Settings and the
// agents then read of it. The setups, the ledger and the registry run for real, and
// each platform is a stand-in. What an account's tools do is in contract.test.ts.

import { existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { eq } from "drizzle-orm";
import { connectionGrants } from "../../db/schema.js";
import { setInstanceTokenInMemory } from "../../instance/instance-identity.js";
import { ACCOUNT_CASES, type AccountCase, type Who } from "../../test/account-cases.js";
import { connectionsWorld } from "../../test/connections-world.js";
import { createTestDb } from "../../test/db.js";
import { OAUTH_PROVIDERS } from "../oauth/oauth-providers.js";

const HOUR = 3_600_000;

let database: ReturnType<typeof createTestDb>;
beforeEach(() => {
  rs.stubEnv("PANTHEON_BASE_ORIGIN", "https://cloud.example.test");
  setInstanceTokenInMemory("romeinst_test");
  database = createTestDb();
});
afterEach(() => {
  database.close();
  setInstanceTokenInMemory(null);
  rs.unstubAllEnvs();
});

/** Rome as it starts over the test's database. */
async function rome(each: AccountCase) {
  const world = connectionsWorld(database.db, [each]);
  await world.registry.load({ deferCapabilities: true });
  /** The accounts that Settings lists, each with its state. */
  const listed = async () => {
    const { kinds } = await world.list();
    return kinds
      .flatMap((entry) => [entry, ...(entry.otherWays ?? [])])
      .flatMap(({ accounts }) => accounts.map(({ id, status }) => [id, status?.state]));
  };
  /** What Settings shows of each account, by its connection. */
  const settings = async () =>
    Object.fromEntries(
      (await world.list()).connections
        .filter(({ id }) => id !== null)
        .map(({ id, status, display }) => [
          id,
          { state: status?.state, account: Object.values(display)[0] },
        ]),
    );
  return {
    ...world,
    /** The person connects an account that Rome does not have. Answers its connection. */
    async connect(who: Who): Promise<string> {
      const before = await settings();
      expect(await world.signIn(each, who)).toMatchObject({ status: "done" });
      const [added, ...more] = Object.keys(await settings()).filter((id) => !(id in before));
      expect(more).toEqual([]);
      return added;
    },
    /** Checks what Settings and the agents read, given who each connection is. */
    async reads(people: Record<string, Who>, state: "working" | "broken" = "working") {
      const shown = Object.entries(people).map(([id, who]) => ({ id, ...each.shown[who] }));
      expect(await settings()).toEqual(
        Object.fromEntries(
          shown.map(({ id, settings: account, lacks }) => [
            id,
            { state: lacks ? "broken" : state, account: expect.objectContaining(account) },
          ]),
        ),
      );
      // An account that agents do not read of is in no list of Settings either.
      expect((await listed()).sort()).toEqual(
        shown
          .flatMap(({ id, agents, lacks }) => (agents ? [[id, lacks ? "broken" : state]] : []))
          .sort(),
      );
      const lines = (await world.header()).map((line) => line.split(" · ").slice(2, 4));
      expect(lines.filter(([stands]) => stands !== "not connected").sort()).toEqual(
        shown.flatMap(({ agents }) => (agents ? [[state, agents]] : [])).sort(),
      );
    },
  };
}

it("has a case for every service", () => {
  const folder = fileURLToPath(new URL("../kinds", import.meta.url));
  const kinds = readdirSync(folder)
    .filter((name) => existsSync(`${folder}/${name}/descriptor.ts`))
    .map((name) => name.replaceAll("-", "_"));
  expect(ACCOUNT_CASES.map(({ kind }) => kind).sort()).toEqual(
    [...kinds, ...OAUTH_PROVIDERS].sort(),
  );
});

describe.each(
  ACCOUNT_CASES.filter(({ fixOnly }) => !fixOnly).map((each) => ({ kind: each.kind, each })),
)("an account of $kind", ({ kind, each }) => {
  it("shows who signed in", async () => {
    const { connect, reads } = await rome(each);
    await reads({ [await connect("first")]: "first" });
  });

  it("stays one account when the person signs in to it again", async () => {
    const { connect, signIn, reads } = await rome(each);
    const id = await connect("first");
    if (each.one) await expect(signIn(each, "first")).rejects.toThrow("already has");
    else
      expect(await signIn(each, "first")).toMatchObject({
        status: "done",
        grant: { connectionId: id },
      });
    await reads({ [id]: "first" });
    expect(await signIn(each, "first", id)).toMatchObject({ status: "done" });
    await reads({ [id]: "first" });
  });

  it.runIf(!each.one)("stands beside a second one", async () => {
    const { connect, reads } = await rome(each);
    await reads({ [await connect("first")]: "first", [await connect("second")]: "second" });
  });

  it(`${each.renews ? "is renewed" : "shows as broken"} when its access is about to end`, async () => {
    const id = await (await rome(each)).connect("first");
    const saved = eq(connectionGrants.custody, id);
    const read = async () => (await database.db.select().from(connectionGrants).where(saved))[0];
    const almostOver = {
      ...((await read()).credential as object),
      expiresAt: new Date(Date.now() + HOUR / 2).toISOString(),
    };
    /** Rome started when the access it holds is almost over. */
    const later = async () => {
      await database.db.update(connectionGrants).set({ credential: almostOver }).where(saved);
      return rome(each);
    };

    const renewed = await later();
    await renewed.registry.renewExpiring(HOUR);
    await renewed.reads({ [id]: "first" }, each.renews ? "working" : "broken");
    expect((await read()).lastRenewedAt !== null).toBe(each.renews === true);
    // Renewing any other kind only confirms the access that Rome has.
    if (each.renews && OAUTH_PROVIDERS.some((provider) => provider === kind))
      expect((await read()).credential).not.toEqual(almostOver);

    const refused = await later();
    refused.platform(kind).refuses = true;
    await refused.registry.renewExpiring(HOUR);
    await refused.reads({ [id]: "first" }, "broken");

    refused.platform(kind).refuses = false;
    expect(await refused.signIn(each, "first", id)).toMatchObject({ status: "done" });
    await refused.reads({ [id]: "first" });
  });

  it("is gone once disconnected, and the others stay", async () => {
    const { connect, app, platform, reads } = await rome(each);
    const left: Record<string, Who> = { [await connect("first")]: "first" };
    if (!each.one) left[await connect("second")] = "second";
    for (const [id, who] of Object.entries(left)) {
      platform(kind).takenBack.length = 0;
      const answer = await app.request(`/connections/${id}`, {
        method: "DELETE",
        headers: { "sec-fetch-site": "same-origin" },
      });
      expect(await answer.json()).toEqual({ ok: true });
      const taken = each.takesBack?.[who];
      expect(platform(kind).takenBack).toEqual(taken ? [taken] : []);
      delete left[id];
      await reads(left);
    }
  });
});

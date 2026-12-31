import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { Effect, type Scope } from "effect";
import { createTestDb, type TestDb } from "../../../test/db.js";
import { ConnectionRegistry } from "../../registry.js";
import { DrizzleConnectionsRepository } from "../../repository-db.js";
import { SetupManager } from "../../setup/manager.js";
import { createLinkedInDescriptor, linkedinMessaging } from "./descriptor.js";
import type { LinkedInBrowser, LinkedInBrowsers } from "./linkedin-browsers.js";
import type { LinkedInSyncSink } from "./linkedin-sync.js";
import { fakeOpencli } from "./test-fakes.js";

type Account = { plain_id?: string; public_id: string; name: string };
const ada: Account = { plain_id: "1", public_id: "ada", name: "Ada" };
const bo: Account = { plain_id: "2", public_id: "bo", name: "Bo" };

/** Browsers by id, `null` for Rome's own, each signed in to at most one account.
 *  `person` signs in to a browser that shows LinkedIn's login page. */
function fakeBrowsers() {
  const signedIn = new Map<string | null, Account | null>([[null, null]]);
  const person = { signsInAs: null as Account | null };
  const read: string[] = [];
  const runOn = (id: string | null) =>
    fakeOpencli(async (args) => {
      const account = signedIn.get(id);
      if (args[1] === "inbox") {
        read.push(account?.name ?? "nobody");
        return { code: 0, stdout: "[]", stderr: "" };
      }
      return {
        code: 0,
        stdout: JSON.stringify({ logged_in: account != null, ...account }),
        stderr: "",
      };
    });
  const inFront = (id: string | null): Effect.Effect<LinkedInBrowser, Error, Scope.Scope> =>
    Effect.sync(() => {
      if (!signedIn.has(id)) signedIn.set(id, null);
      return {
        run: runOn(id),
        openTab: async () => {
          signedIn.set(id, person.signsInAs);
          return true;
        },
        takeSignIn: Effect.sync(() => {
          const account = signedIn.get(id);
          signedIn.set(id, null);
          return [{ account }];
        }),
        giveSignIn: ([given]) =>
          Effect.sync(() => void signedIn.set(id, given!.account as Account)),
        isOpen: () => true,
        closed: Effect.never,
      };
    });
  const browsers: LinkedInBrowsers = {
    runOn,
    inFront,
    remove: (id) => Effect.sync(() => void signedIn.delete(id)),
    removeUnused: (inUse) =>
      Effect.map(inUse, (used) => {
        for (const id of signedIn.keys()) if (id !== null && !used.has(id)) signedIn.delete(id);
      }),
  };
  return { browsers, signedIn, person, read };
}

describe("several LinkedIn accounts", () => {
  let testDb: TestDb | undefined;
  let registry: ConnectionRegistry;

  afterEach(async () => {
    await registry.stopAll();
    testDb?.close();
  });

  function setUp() {
    testDb = createTestDb();
    registry = new ConnectionRegistry({ repository: new DrizzleConnectionsRepository(testDb.db) });
    const fake = fakeBrowsers();
    registry.register(
      createLinkedInDescriptor({
        syncSinkOf: () =>
          ({
            getThreadCursors: async () => new Map(),
            upsertThreads: async () => {},
          }) as unknown as LinkedInSyncSink,
        grants: () => registry.grantsOf("linkedin"),
        minIntervalMs: 60_000,
        maxIntervalMs: 60_000,
        browsers: fake.browsers,
      }),
      {
        messaging: linkedinMessaging({
          syncSinkOf: () =>
            ({
              getThreadCursors: async () => new Map(),
              upsertThreads: async () => {},
            }) as unknown as LinkedInSyncSink,
          grants: () => registry.grantsOf("linkedin"),
          minIntervalMs: 60_000,
          maxIntervalMs: 60_000,
          browsers: fake.browsers,
        }),
      },
    );
    const manager = new SetupManager({ registry });
    /** Connects, or reconnects `connectionId`, as `account` when asked to sign in. */
    const connect = async (account: Account | null, connectionId?: string) => {
      fake.person.signsInAs = account;
      const { cid } = await manager.start({ connectionKind: "linkedin", connectionId }, "session");
      return rs.waitFor(() => {
        const state = manager.state(cid);
        if (state?.status !== "done" && state?.status !== "failed") throw new Error("still going");
        return state;
      });
    };
    /** Each connection's account, and the account its browser is signed in to. */
    const accounts = async () =>
      Object.fromEntries(
        (await registry.grantsOf("linkedin")).map(({ material, account }) => [
          account?.displayName,
          fake.signedIn.get(material.browser ?? null)?.name,
        ]),
      );
    const idOf = async (name: string) =>
      (await registry.grantsOf("linkedin")).find(({ account }) => account?.displayName === name)!
        .connectionId;
    return { ...fake, connect, accounts, idOf };
  }

  it("signs the first account in to Rome's own browser and the next to one of its own", async () => {
    const { connect, accounts, signedIn } = setUp();
    await connect(ada);
    expect(signedIn.get(null)).toBe(ada);
    await connect(bo);
    expect(await accounts()).toEqual({ Ada: "Ada", Bo: "Bo" });
    expect(signedIn.get(null)).toBe(ada);
    expect(signedIn.size).toBe(2);
  });

  it("reads each account's inbox in its own browser", async () => {
    const { connect, read } = setUp();
    await connect(ada);
    await connect(bo);
    await rs.waitFor(() => expect([...read].sort()).toEqual(["Ada", "Bo"]));
  });

  it("moves another account that a reconnect signs in to a browser of its own", async () => {
    const { connect, accounts, idOf, signedIn, read } = setUp();
    await connect(ada);
    await rs.waitFor(() => expect(read).toEqual(["Ada"]));
    signedIn.set(null, null);
    const first = await idOf("Ada");

    const state = await connect(bo, first);

    expect(state).toMatchObject({ status: "done", grant: { insteadOf: expect.any(String) } });
    expect(signedIn.get(null)).toBeNull();
    expect(await accounts()).toEqual({ Ada: undefined, Bo: "Bo" });
    expect(await idOf("Ada")).toBe(first);
  });

  it("reconnects an account in the browser it has", async () => {
    const { connect, accounts, idOf, signedIn } = setUp();
    await connect(ada);
    await connect(bo);
    const own = [...signedIn.keys()].find((id) => id !== null)!;
    signedIn.set(own, null);
    await connect(bo, await idOf("Bo"));
    expect(await accounts()).toEqual({ Ada: "Ada", Bo: "Bo" });
    expect([...signedIn.keys()]).toEqual([null, own]);
  });

  it("keeps one browser for an account that is added again", async () => {
    const { connect, accounts, signedIn } = setUp();
    await connect(ada);
    await connect(bo);
    await connect(bo);
    expect(await accounts()).toEqual({ Ada: "Ada", Bo: "Bo" });
    expect(signedIn.size).toBe(2);
  });

  it("refuses a sign-in that names no account beside a connected one", async () => {
    const { connect, accounts, signedIn } = setUp();
    await connect(ada);
    const state = await connect({ public_id: "bo", name: "Bo" });
    expect(state).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("could not tell which LinkedIn account"),
    });
    expect(await accounts()).toEqual({ Ada: "Ada" });
    expect(signedIn.size).toBe(1);
  });

  it("removes an account's own browser when it is disconnected", async () => {
    const { connect, accounts, idOf, signedIn } = setUp();
    await connect(ada);
    await connect(bo);
    await registry.disconnect(await idOf("Bo"));
    expect(await accounts()).toEqual({ Ada: "Ada" });
    expect([...signedIn.keys()]).toEqual([null]);
  });
});

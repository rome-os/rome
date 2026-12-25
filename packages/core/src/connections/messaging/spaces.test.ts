import type { Account } from "@rome-os/app-runtime";
import { describe, expect, it } from "@rstest/core";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { createTestDb } from "../../test/db.js";
import { type FakeConnection, fakeRegistry, messagingOver } from "../../test/fake-connections.js";
import { SPACES_WAIT_MS } from "./spaces.js";

const DIVIDED: Account = { platform: "divided", id: "bot" };
const WHOLE: Account = { platform: "whole", id: "team" };
const PERSONS: Account = { platform: "persons", id: "ray" };

/** Rome with an account an app divides, one it does not, and a person's own. */
function rome({ db = createTestDb().db, connected = ["c1", "c2", "c3"] } = {}) {
  const app = {
    down: false,
    hangs: false,
    spaces: [
      { id: "lab", name: "Lab" },
      { id: "hikes", name: "Hikes" },
    ],
  };
  const send = async () => ({ messageId: "sent" });
  const all: FakeConnection[] = [
    {
      id: "c1",
      connectionKind: "divided",
      link: "own_account",
      client: { send, spaces: { list: () => (app.hangs ? new Promise(() => {}) : app.spaces) } },
      works: () => !app.down,
    },
    {
      id: "c2",
      connectionKind: "whole",
      link: "own_account",
      client: { send },
      works: () => !app.down,
    },
    { id: "c3", connectionKind: "persons", link: "delegate", client: { send } },
  ];
  const accounts: Record<string, Account> = { c1: DIVIDED, c2: WHOLE, c3: PERSONS };
  const messaging = messagingOver(
    fakeRegistry(all.filter(({ id }) => connected.includes(id))),
    (id) => accounts[id] ?? null,
    db,
  );
  return {
    db,
    app,
    messaging,
    turn: (account: Account, id: string, listening: boolean) =>
      Effect.runPromise(messaging.setListening({ account, id }, listening)),
    listed: async () => {
      const { spaces, complete } = await Effect.runPromise(messaging.spaces());
      return {
        complete,
        spaces: spaces.map((space) => [
          space.account.platform,
          space.id,
          space.name,
          space.listening,
        ]),
      };
    },
  };
}

describe("the spaces of Rome's own accounts", () => {
  it("lists each space an app names, and an account it does not divide as one, all listened to", async () => {
    expect(await rome().listed()).toEqual({
      complete: true,
      spaces: [
        ["divided", "lab", "Lab", true],
        ["divided", "hikes", "Hikes", true],
        ["whole", "team", null, true],
      ],
    });
  });

  it("turns one off and no other, keeps that over a restart, and turns it on again", async () => {
    const before = rome();
    await before.turn(DIVIDED, "lab", false);
    await before.turn(DIVIDED, "lab", false);
    const after = rome({ db: before.db });
    expect((await after.listed()).spaces).toEqual([
      ["divided", "lab", "Lab", false],
      ["divided", "hikes", "Hikes", true],
      ["whole", "team", null, true],
    ]);
    await after.turn(DIVIDED, "lab", true);
    expect((await after.listed()).spaces[0]).toEqual(["divided", "lab", "Lab", true]);
  });

  it("turns off while the sign-in is broken, and lists what is off by the name last given", async () => {
    const { app, turn, listed } = rome();
    await turn(DIVIDED, "lab", false);
    await listed();
    app.down = true;
    await turn(DIVIDED, "hikes", false);
    await turn(WHOLE, "team", false);
    expect(await listed()).toEqual({
      complete: false,
      spaces: [
        ["divided", "hikes", null, false],
        ["divided", "lab", "Lab", false],
        ["whole", "team", null, false],
      ],
    });
  });

  it("waits only so long for an app that does not answer, and lists the rest", async () => {
    const { app, turn, messaging } = rome();
    await turn(DIVIDED, "lab", false);
    app.hangs = true;
    const answer = await Effect.runPromise(
      Effect.gen(function* () {
        const asking = yield* Effect.forkChild(messaging.spaces());
        yield* TestClock.adjust(SPACES_WAIT_MS);
        return yield* Fiber.join(asking);
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(answer).toEqual({
      complete: false,
      spaces: [
        { account: DIVIDED, id: "lab", name: null, listening: false },
        { account: WHOLE, id: "team", name: null, listening: true },
      ],
    });
  });

  it("stays off when Rome leaves the space or the account is disconnected, and comes back", async () => {
    const { db, app, turn, listed } = rome();
    await turn(DIVIDED, "lab", false);
    await listed();
    const spaces = app.spaces;
    app.spaces = [];
    expect((await listed()).spaces[0]).toEqual(["divided", "lab", "Lab", false]);
    app.spaces = spaces;
    expect((await listed()).spaces[0]).toEqual(["divided", "lab", "Lab", false]);

    expect((await rome({ db, connected: ["c2"] }).listed()).spaces).toEqual([
      ["whole", "team", null, true],
    ]);
    expect((await rome({ db }).listed()).spaces[0]).toEqual(["divided", "lab", "Lab", false]);
  });

  it("refuses a space no own account of Rome's can have", async () => {
    const { turn } = rome();
    for (const [account, id] of [
      [PERSONS, "ray"],
      [{ platform: "divided", id: "other-bot" }, "lab"],
      [DIVIDED, "bot"],
      [WHOLE, "lab"],
    ] as const) {
      await expect(turn(account, id, false)).rejects.toMatchObject({ _tag: "NoSuchSpace" });
    }
  });
});

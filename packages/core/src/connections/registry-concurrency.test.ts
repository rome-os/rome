// Changes to a connection are turns of its group's mailbox
// (docs/design/connections-state-machine.md): two grants on one connection
// land in the order they were asked for, connections of different groups
// never wait for each other, and work that waits on a platform, such as a
// renewal, holds up no turn. A gated copy of a credential keeps a grant's caller
// waiting after its turn, so a competitor can be fired meanwhile.

import { describe, expect, it } from "@rstest/core";
import { createTestDb } from "../test/db.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import type { ConnectionsRepository } from "./repository.js";
import { ConnectionRegistry } from "./registry.js";
import type { CredentialCopies } from "./credential-copies.js";
import { copying, makePasteTalk, renewsWith } from "./test-fixtures.js";
import type { Credential } from "./types.js";

// A macrotask flush: lets the queued mutation bodies (which run on microtasks
// off the promise chain) reach their first awaited ledger write before we act.
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Copies whose FIRST sync parks on a test-controlled gate. A grant's caller
 *  waits for its copies after the grant's turn, so a parked sync holds the
 *  first caller while a competitor runs. Every later sync passes straight
 *  through. */
function makeGatedCopies(): { copies: CredentialCopies; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let gatedOnce = false;
  const copies: CredentialCopies = {
    async sync() {
      if (gatedOnce) return;
      gatedOnce = true;
      await gate;
    },
    async clear() {},
  };
  return { copies, release };
}

function makeLedger(): ConnectionsRepository {
  return new DrizzleConnectionsRepository(createTestDb().db);
}

describe("one connection: grants land in the order asked", () => {
  // Acceptance: concurrent grant + grant on the same grant — exactly one
  // final authorized grant whose credential, account, and grantedAt are ONE
  // grant's complete outcome (the later-issued one), with no field mixing
  // and no split between the ledger row and the live in-memory credential.
  it("two grants: the later-issued one's complete outcome wins, no field mixing", async () => {
    const { copies, release } = makeGatedCopies();
    const ledger = makeLedger();
    // Monotonic clock so the two grants stamp distinct grantedAt values:
    // connect() takes tick 1 (createdAt); each grant takes two (a createdAt
    // for a mint, then its grantedAt), so #1 stamps tick 3 and #2 tick 5.
    let tick = 0;
    const registry = new ConnectionRegistry({
      repository: ledger,
      clock: () => new Date(1000 * ++tick),
    });
    const fx = makePasteTalk();
    registry.register(fx.descriptor, fx);
    copying(registry, copies);
    const conn = await registry.connect("fake-telegram");

    const first = registry.giveGrant(conn.connectionKind, conn.id, {
      credential: { material: { token: "tok1" }, expiresAt: "never" },
      account: { id: "1", name: "one", handle: "one" },
    });
    const second = registry.giveGrant(conn.connectionKind, conn.id, {
      credential: { material: { token: "tok2" }, expiresAt: "never" },
      account: { id: "1", name: "two", handle: "two" },
    });

    await flush(); // the first grant's caller parks on its copies
    release();
    await Promise.all([first, second]);

    // The final ledger row is the SECOND grant's complete triple.
    const rec = await ledger.grantOf(conn.id);
    expect(rec?.state).toBe("authorized");
    expect(rec?.credential?.material).toEqual({ kind: "inline", record: { token: "tok2" } });
    expect(rec?.account).toEqual({ id: "1", name: "two", handle: "two" });
    // grantedAt is the later grant's stamp (tick 5), never mixed with #1's.
    expect((rec?.grantedAt as Date).getTime()).toBe(5000);

    // No split-brain: the live capability was built with the SAME credential the
    // ledger row records (tok2), not the earlier grant's tok1.
    const latest = fx.talkerFactory.instances.at(-1);
    expect(latest?.state.starts.at(-1)?.cred.material).toEqual({ token: "tok2" });
    expect(conn.grantState()).toBe("authorized");
  });
});

describe("different groups: no connection waits for another", () => {
  it("a parked grant on one connection does not block another connection's grant", async () => {
    const fx = makePasteTalk();
    // Gate only connection A's grant.
    const { copies, release } = makeGatedCopies();
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    registry.register(fx.descriptor, fx);
    copying(registry, copies);
    registry.register({ ...fx.descriptor, id: "fake-signal" }, fx);
    const connA = await registry.connect("fake-telegram");
    const connB = await registry.connect("fake-signal");

    const aGrant = registry.giveGrant(connA.connectionKind, connA.id, {
      credential: fx.validCredential(),
    });
    const bGrant = registry.giveGrant(connB.connectionKind, connB.id, {
      credential: fx.validCredential(),
    });

    // Connection B's grant completes while A's is still parked.
    await bGrant;
    expect(connB.grantState()).toBe("authorized");
    let aSettled = false;
    void aGrant.then(() => {
      aSettled = true;
    });
    await flush();
    expect(aSettled).toBe(false);

    release();
    await aGrant;
    expect(connA.grantState()).toBe("authorized");
  });
});

describe("work beside the mailbox: a renewal holds up no turn", () => {
  it("grants and disconnects while a renewal waits on the platform, whose late answer changes nothing", async () => {
    const fx = makePasteTalk();
    let answer: (cred: Credential) => void = () => {};
    let asked = 0;
    const ledger = makeLedger();
    const registry = new ConnectionRegistry({ repository: ledger });
    registry.register(
      {
        ...fx.descriptor,
        renew: renewsWith(
          () =>
            new Promise((resolve) => {
              asked += 1;
              answer = resolve;
            }),
        ),
      },
      fx,
    );
    const conn = await registry.connect("fake-telegram");
    await registry.giveGrant(conn.connectionKind, conn.id, {
      credential: {
        material: { token: "expiring" },
        expiresAt: new Date(Date.now() + 1_000),
      },
    });
    void registry.renewExpiring(60_000);
    await flush();

    await registry.giveGrant(conn.connectionKind, conn.id, {
      credential: {
        material: { token: "regranted" },
        expiresAt: "never",
      },
    });
    answer({ material: { token: "late" }, expiresAt: "never" });
    await flush();
    expect((await ledger.grantOf(conn.id))?.credential?.material).toEqual({
      kind: "inline",
      record: { token: "regranted" },
    });

    await registry.giveGrant(conn.connectionKind, conn.id, {
      credential: {
        material: { token: "expiring again" },
        expiresAt: new Date(Date.now() + 1_000),
      },
    });
    void registry.renewExpiring(60_000);
    await flush();
    expect(asked).toBe(2);
    await registry.disconnect(conn.id);
    expect(registry.all()).toEqual([]);
    answer({ material: { token: "later" }, expiresAt: "never" });
    await flush();
    await expect(ledger.grantOf(conn.id)).resolves.toBeNull();
  });
});

describe("stopping: Rome finishes what runs and starts nothing", () => {
  it("starts no renewal for a timed check handled while capabilities drain", async () => {
    let drained!: () => void;
    const draining = new Promise<void>((resolve) => {
      drained = resolve;
    });
    const fx = makePasteTalk({ stop: () => draining });
    let asked = 0;
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    registry.register(
      {
        ...fx.descriptor,
        renew: renewsWith(async () => {
          asked += 1;
          return { material: { token: "renewed" }, expiresAt: "never" };
        }),
      },
      fx,
    );
    const conn = await registry.connect("fake-telegram");
    await registry.giveGrant(conn.connectionKind, conn.id, {
      credential: {
        material: { token: "expiring" },
        expiresAt: new Date(Date.now() + 1_000),
      },
    });

    let done = false;
    const stopped = registry.stopAll().then(() => (done = true));
    await flush();
    await registry.renewExpiring(60_000);
    expect(done).toBe(false);
    drained();
    await stopped;

    expect(asked).toBe(0);
  });
});

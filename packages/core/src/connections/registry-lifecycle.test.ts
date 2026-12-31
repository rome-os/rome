// Registry lifecycle tests
//
// Covers:
//   Scenario 11 — Subscription gating (both directions)
//   Scenario 12 — Rehydration on DrizzleConnectionsRepository
//   Scenario 13 — a capability's own state
//   Extra: remove(id) stops instances and cascades the connection's grants

import type { Service } from "./service-adapter.js";
import type { MessagingAdapter } from "./messaging/adapter.js";
import { settled } from "./actor/messaging-client.js";
import { Effect } from "effect";
import { describe, it, expect, rs } from "@rstest/core";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import { ConnectionRegistry } from "./registry.js";
import { createTestDb } from "../test/db.js";
import {
  uncheckedAdapter,
  CredentialRejected,
  copying,
  makeCopiedGrant,
  fakeService,
  makeFakeActor,
  makeFakeTalker,
  makePasteTalk,
  makeRenewableAct,
  makeRecordingSleep,
  renewsWith,
  takesBackWith,
} from "./test-fixtures.js";
import type { ConnectionsRepository } from "./repository.js";
import type { Credential, RuntimeKit } from "./types.js";

// Ledger factory — a fresh drizzle-backed ledger per test

function makeLedger(): { ledger: ConnectionsRepository; close: () => void } {
  const { db, close } = createTestDb();
  return { ledger: new DrizzleConnectionsRepository(db), close };
}

// Scenario 12 — Rehydration (drizzle ledger only per spec)

describe("Scenario 12 — rehydration (drizzle ledger only)", () => {
  it("fresh registry over same db unlocks without grant", async () => {
    const { db, close } = createTestDb();
    try {
      const { descriptor: desc, messaging, talkerFactory: tf1, validCredential } = makePasteTalk();

      // Registry A: connect + import
      const ledgerA = new DrizzleConnectionsRepository(db);
      const registryA = new ConnectionRegistry({ repository: ledgerA });
      registryA.register(desc, { messaging });
      const connA = await registryA.connect("fake-telegram", "my-telegram");
      await registryA.giveGrant(connA.connectionKind, connA.id, { credential: validCredential() });
      expect(connA.isUnlocked("chat")).toBe(true);
      const connAId = connA.id;

      // Registry B: fresh registry over same db, same descriptor
      const ledgerB = new DrizzleConnectionsRepository(db);
      const { descriptor: desc2, messaging: messaging2, talkerFactory: tf2 } = makePasteTalk();
      const registryB = new ConnectionRegistry({ repository: ledgerB });
      registryB.register(desc2, { messaging: messaging2 });
      await registryB.load();

      const connB = registryB.get(connAId);
      expect(connB).toBeDefined();
      expect(connB.connectionKind).toBe("fake-telegram");
      expect(connB.label).toBe("my-telegram");
      expect(connB.isUnlocked("chat")).toBe(true);
      expect(connB.status().chat).toEqual({ state: "unlocked" });
      // No new grant: tf2 got a build call because the credential was persisted
      expect(tf2.instances.length).toBeGreaterThanOrEqual(1);
      // tf1 was built once (registryA), tf2 was built once (registryB load)
      expect(tf1.instances).toHaveLength(1);
    } finally {
      close();
    }
  });

  // Load reads only the store: an expired credential loads as it is, and the
  // renewal pass renews it. DrizzleConnectionsRepository reconstitutes
  // PersistedCredential.expiresAt back into a Date (the credential column is JSON, so
  // SQLite hands back an ISO string), so the pass sees it as expiring.
  it("expired credential at load: loads without renewing, and the renewal pass renews it", async () => {
    const { db, close } = createTestDb();
    try {
      // Build a descriptor with a renewable scheme (1 success)
      const { descriptor, actorFactory } = makeRenewableAct({ successCount: 1 });

      const ledgerA = new DrizzleConnectionsRepository(db);
      const registryA = new ConnectionRegistry({ repository: ledgerA });
      registryA.register(descriptor);
      const connA = await registryA.connect("fake-github");

      // Import an EXPIRED credential (expiresAt in the past)
      const expiredCred = {
        material: { token: "expired-token" },
        expiresAt: new Date(Date.now() - 10_000), // 10 seconds ago
      };
      await registryA.giveGrant(connA.connectionKind, connA.id, { credential: expiredCred });
      const connAId = connA.id;

      // Registry B: load keeps the expired credential and calls no renewer.
      const ledgerB = new DrizzleConnectionsRepository(db);
      const {
        descriptor: desc2,
        actorFactory: af2,
        userScheme: scheme2,
      } = makeRenewableAct({
        successCount: 1,
      });
      const registryB = new ConnectionRegistry({ repository: ledgerB });
      registryB.register(desc2);
      await registryB.load();

      const connB = registryB.get(connAId);
      expect(connB.status().act).toEqual({ state: "unlocked" });
      expect(scheme2.renewsRemaining).toBe(1);
      expect(af2.instances).toHaveLength(1);

      await registryB.renewExpiring(60_000);
      expect(scheme2.renewsRemaining).toBe(0);
      expect(connB.grantState()).toBe("authorized");
      // The actor load built on the expired credential is replaced.
      expect(af2.instances).toHaveLength(2);
      expect(af2.instances[0].state.stopCount).toBe(1);
      // Suppress unused var for actorFactory (registryA side)
      void actorFactory;
    } finally {
      close();
    }
  });

  it("builds the client on the scopes the grant had when a renewal names none", async () => {
    const { db, close } = createTestDb();
    try {
      const { descriptor, actorFactory } = makeRenewableAct({ successCount: 1 });
      const built: Credential[] = [];
      const build = actorFactory.build;
      actorFactory.build = (credential) => {
        built.push(credential);
        return build(credential);
      };
      const registry = new ConnectionRegistry({ repository: new DrizzleConnectionsRepository(db) });
      registry.register(descriptor);
      const connection = await registry.giveGrant(descriptor.id, undefined, {
        credential: {
          material: { token: "t" },
          expiresAt: new Date(0),
          scopes: ["read"],
        },
      });
      await registry.renewExpiring(60_000);
      expect(built.map(({ scopes }) => scopes)).toEqual([["read"], ["read"]]);
      expect(connection.scopes).toEqual(["read"]);
    } finally {
      close();
    }
  });

  // A pasted scheme refuses to renew the expired credential load kept, so
  // the renewal pass breaks the grant.
  it("expired credential at load: a refused renewal on the pass breaks it", async () => {
    const { db, close } = createTestDb();
    try {
      // renewableAct with successCount=0 → always fix on renew
      const { descriptor } = makeRenewableAct({ successCount: 0 });

      const ledgerA = new DrizzleConnectionsRepository(db);
      const registryA = new ConnectionRegistry({ repository: ledgerA });
      registryA.register(descriptor);
      const connA = await registryA.connect("fake-github");

      // Import an expired credential
      const expiredCred = {
        material: { token: "expired-again" },
        expiresAt: new Date(Date.now() - 1_000),
      };
      await registryA.giveGrant(connA.connectionKind, connA.id, { credential: expiredCred });
      const connAId = connA.id;

      // Registry B: load keeps it; the pass's renewal is refused.
      const ledgerB = new DrizzleConnectionsRepository(db);
      const { descriptor: desc2 } = makeRenewableAct({ successCount: 0 });
      const registryB = new ConnectionRegistry({ repository: ledgerB });
      registryB.register(desc2);
      await registryB.load();

      const connB = registryB.get(connAId);
      expect(connB.grantState()).toBe("authorized");
      await registryB.renewExpiring(60_000);
      expect(connB.act).toBeNull();
      expect(connB.status().act).toEqual({ state: "needs-auth" });
      expect(connB.grantState()).toBe("degraded");
    } finally {
      close();
    }
  });
});

// Scenario 13 — a capability's own state

/** A fake chat kind whose every capability build hands its kit to `kits`. */
function keepingKits() {
  const kits: RuntimeKit[] = [];
  const fx = makePasteTalk();
  const messaging: MessagingAdapter = {
    ...fx.messaging,
    createClient(account, kit) {
      kits.push(kit);
      return fx.messaging.createClient(account, kit);
    },
  };
  return { ...fx, messaging, kits };
}

describe("Scenario 13 — a capability's own state", () => {
  it("keeps it beside the grant, which it neither changes nor restarts", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, messaging, talkerFactory, validCredential, kits } = keepingKits();
      const registry = new ConnectionRegistry({ repository: ledger });
      registry.register(descriptor, { messaging });
      const conn = await registry.connect("fake-telegram");
      await registry.giveGrant(conn.connectionKind, conn.id, { credential: validCredential() });
      const granted = await ledger.grantOf(conn.id);

      await settled(kits[0]!.privateState.save({ session: "moved-on" }));

      expect(await settled(kits[0]!.privateState.load)).toEqual({ session: "moved-on" });
      expect(await ledger.grantOf(conn.id)).toEqual(granted);
      expect(talkerFactory.instances).toHaveLength(1);
      expect(talkerFactory.instances[0]!.state.stopCount).toBe(0);
    } finally {
      close();
    }
  });

  it("is there again after a restart", async () => {
    const { ledger, close } = makeLedger();
    try {
      const first = keepingKits();
      const registryA = new ConnectionRegistry({ repository: ledger });
      registryA.register(first.descriptor, first);
      const conn = await registryA.connect("fake-telegram");
      await registryA.giveGrant(conn.connectionKind, conn.id, {
        credential: first.validCredential(),
      });
      await settled(first.kits[0]!.privateState.save({ session: "moved-on" }));
      await registryA.stopAll();

      const second = keepingKits();
      const registryB = new ConnectionRegistry({ repository: ledger });
      registryB.register(second.descriptor, second);
      await registryB.load();

      expect(await settled(second.kits[0]!.privateState.load)).toEqual({ session: "moved-on" });
    } finally {
      close();
    }
  });

  it("keeps it through a renewal of the same grant", async () => {
    const { ledger, close } = makeLedger();
    try {
      const kits: RuntimeKit[] = [];
      const { descriptor } = makeCopiedGrant({ successCount: 1 });
      const registry = new ConnectionRegistry({ repository: ledger });
      registry.register(descriptor, {
        messaging: uncheckedAdapter({
          features: [],
          createClient({ credential: cred }, kit) {
            kits.push(kit);
            return makeFakeTalker(cred);
          },
        }),
      });
      const conn = await registry.connect(descriptor.id);
      await registry.giveGrant(conn.connectionKind, conn.id, {
        credential: {
          material: { token: "expiring" },
          expiresAt: new Date(Date.now() + 1_000),
        },
      });
      await settled(kits[0]!.privateState.save({ session: "moved-on" }));

      await registry.renewExpiring(60_000);

      expect(kits).toHaveLength(2);
      expect(await settled(kits[1]!.privateState.load)).toEqual({ session: "moved-on" });
    } finally {
      close();
    }
  });

  it("starts a new grant without it, whatever the last grant's capability saves late", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, messaging, validCredential, kits } = keepingKits();
      const registry = new ConnectionRegistry({ repository: ledger });
      registry.register(descriptor, { messaging });
      const conn = await registry.connect("fake-telegram");
      await registry.giveGrant(conn.connectionKind, conn.id, { credential: validCredential() });
      const [old] = kits;
      await settled(old!.privateState.save({ session: "old" }));

      await registry.giveGrant(conn.connectionKind, conn.id, {
        credential: {
          material: { token: "paired-again" },
          expiresAt: "never",
        },
      });
      const fresh = kits.at(-1)!;
      expect(fresh).not.toBe(old);
      expect(await settled(fresh.privateState.load)).toBeNull();

      // The old capability's last save lands before and after the new one's.
      await settled(old!.privateState.save({ session: "old, stopping" }));
      expect(await settled(fresh.privateState.load)).toBeNull();
      await settled(fresh.privateState.save({ session: "new" }));
      await settled(old!.privateState.save({ session: "old, later still" }));
      expect(await settled(fresh.privateState.load)).toEqual({ session: "new" });
    } finally {
      close();
    }
  });

  it("goes with its connection, and a late save brings none back", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, messaging, validCredential, kits } = keepingKits();
      const registry = new ConnectionRegistry({ repository: ledger });
      registry.register(descriptor, { messaging });
      const conn = await registry.connect("fake-telegram");
      await registry.giveGrant(conn.connectionKind, conn.id, { credential: validCredential() });
      await settled(kits[0]!.privateState.save({ session: "moved-on" }));

      await registry.remove(conn.id);
      await settled(kits[0]!.privateState.save({ session: "late" }));

      expect(await settled(kits[0]!.privateState.load)).toBeNull();
      expect(await ledger.get(conn.id)).toBeNull();
    } finally {
      close();
    }
  });
});

// Extra: remove(id) stops instances and cascades the connection's grants

describe("remove(id) — teardown and cascade", () => {
  it("remove stops talker instance and removes connection from registry", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, messaging, talkerFactory, validCredential } = makePasteTalk();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry.register(descriptor, { messaging });
      const conn = await registry.connect("fake-telegram");
      await registry.giveGrant(conn.connectionKind, conn.id, { credential: validCredential() });

      expect(talkerFactory.instances).toHaveLength(1);
      const talker = talkerFactory.instances[0];
      expect(talker.state.stopCount).toBe(0);

      await registry.remove(conn.id);

      // Instance was stopped
      expect(talker.state.stopCount).toBe(1);
      // Connection is no longer in registry
      expect(() => registry.get(conn.id)).toThrow(/unknown connection/);
      expect(registry.all()).toHaveLength(0);
    } finally {
      close();
    }
  });
});

// stopAll() — graceful-shutdown drain

describe("stopAll() awaits each transport drain", () => {
  it("stops every live capability across connections without touching grant state", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, messaging, talkerFactory, validCredential } = makePasteTalk();
      const registry = new ConnectionRegistry({ repository: ledger });
      registry.register(descriptor, { messaging });
      const conn = await registry.connect("fake-telegram");
      await registry.giveGrant(conn.connectionKind, conn.id, { credential: validCredential() });
      const talker = talkerFactory.instances[0];
      expect(talker.state.stopCount).toBe(0);

      await registry.stopAll();

      expect(talker.state.stopCount).toBe(1);
      // Grant state untouched — the next boot's load() rehydrates and rebuilds.
      expect(conn.grantState()).toBe("authorized");
      // Connection is NOT removed.
      expect(registry.all()).toHaveLength(1);
    } finally {
      close();
    }
  });

  it("awaits an async stop() drain to completion before returning", async () => {
    // Models grammy's bot.stop() resolving on a later microtask: stopAll must
    // await it, so state.stopResolved is bumped by the time stopAll returns.
    const { ledger, close } = makeLedger();
    try {
      const fixture = makePasteTalk({ asyncStop: true });
      const registry = new ConnectionRegistry({ repository: ledger });
      registry.register(fixture.descriptor, fixture);
      const conn = await registry.connect("fake-telegram");
      await registry.giveGrant(conn.connectionKind, conn.id, {
        credential: fixture.validCredential(),
      });
      const talker = fixture.talkerFactory.instances[0];

      const done = registry.stopAll();
      // The drain has not resolved yet (it resolves on a microtask); stopAll's
      // returned promise must not resolve until it has.
      expect(talker.state.stopResolved).toBe(0);
      await done;
      expect(talker.state.stopResolved).toBe(1);
    } finally {
      close();
    }
  });
});

// Copies follow grant state
//
// The registry tells of each changed credential off grant transitions, with
// no capability build involved: sync when a grant reaches authorized (fresh
// grant, renew, boot rehydration), clear on disconnect AND on degrade. A sync
// failure never fails the transition.

describe("copies of a credential follow grant state", () => {
  it("syncs on grant with the grant's material AND account", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, copies, userCredential } = makeCopiedGrant();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry.register(descriptor);
      copying(registry, copies);
      const conn = await registry.connect("fake-oauth-provider");
      // No copies before any grant is authorized.
      expect(copies.syncs).toHaveLength(0);

      await registry.giveGrant(conn.connectionKind, conn.id, {
        credential: userCredential(),
        account: {
          id: "octocat",
          name: "octocat",
          handle: "octocat",
        },
      });

      expect(copies.syncs).toEqual([
        {
          material: { accessToken: "initial-user-token" },
          account: expect.objectContaining({ name: "octocat", handle: "octocat" }),
        },
      ]);
      expect(copies.clears).toBe(0);
    } finally {
      close();
    }
  });

  it("clears on disconnect", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, copies, userCredential } = makeCopiedGrant();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry.register(descriptor);
      copying(registry, copies);
      const conn = await registry.connect("fake-oauth-provider");
      await registry.giveGrant(conn.connectionKind, conn.id, {
        credential: userCredential(),
        account: {
          id: "octocat",
          name: "octocat",
          handle: "octocat",
        },
      });

      await registry.disconnect(conn.id);

      expect(copies.clears).toBe(1);
    } finally {
      close();
    }
  });

  it("clears on degrade (an expired credential that can't renew)", async () => {
    // A pre-expired credential over a scheme that always refuses:
    // load syncs it as it is, then the renewal pass is refused → degrades →
    // the copies clear.
    const { db, close } = createTestDb();
    try {
      const { descriptor, userScheme } = makeCopiedGrant({ successCount: 0 });
      const ledgerA = new DrizzleConnectionsRepository(db);
      const registryA = new ConnectionRegistry({
        repository: ledgerA,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registryA.register(descriptor);
      const conn = await registryA.connect("fake-oauth-provider");
      await registryA.giveGrant(conn.connectionKind, conn.id, {
        credential: {
          material: { accessToken: "stale" },
          expiresAt: new Date(Date.now() - 60_000),
        },
      });
      void userScheme;

      // Fresh registry over the same ledger: load() finds the expired credential.
      const { descriptor: desc2, copies: copies2 } = makeCopiedGrant({ successCount: 0 });
      const registryB = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db),
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registryB.register(desc2);
      copying(registryB, copies2);
      await registryB.load();
      await registryB.getRepository().settled();
      expect(copies2.syncs).toHaveLength(1);
      await registryB.renewExpiring(60_000);

      expect(registryB.find("fake-oauth-provider")[0].grantState()).toBe("degraded");
      expect(copies2.clears).toBe(1);
    } finally {
      close();
    }
  });

  it("re-materializes on boot rehydration for an authorized grant", async () => {
    const { db, close } = createTestDb();
    try {
      const { descriptor, userCredential } = makeCopiedGrant();
      const registryA = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db),
      });
      registryA.register(descriptor);
      const conn = await registryA.connect("fake-oauth-provider");
      await registryA.giveGrant(conn.connectionKind, conn.id, {
        credential: userCredential(),
        account: {
          id: "octocat",
          name: "octocat",
          handle: "octocat",
        },
      });

      // Boot: a fresh registry over the same ledger writes the copies again in
      // process (the container's tmpfs was wiped) — account intact.
      const { descriptor: desc2, copies: copies2 } = makeCopiedGrant();
      const registryB = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db),
      });
      registryB.register(desc2);
      copying(registryB, copies2);
      await registryB.load();
      await registryB.getRepository().settled();

      expect(copies2.syncs).toEqual([
        {
          material: { accessToken: "initial-user-token" },
          account: { id: "octocat", name: "octocat", handle: "octocat" },
        },
      ]);
    } finally {
      close();
    }
  });

  it("a sync failure is swallowed — it never fails the grant", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, copies, userCredential } = makeCopiedGrant();
      copies.nextSyncError = new Error("tmpfs gone");
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry.register(descriptor);
      copying(registry, copies);
      const conn = await registry.connect("fake-oauth-provider");

      // The disk error does not propagate; the grant still lands authorized.
      await registry.giveGrant(conn.connectionKind, conn.id, { credential: userCredential() });
      expect(conn.grantState()).toBe("authorized");
      // The ledger is authoritative; the next transition re-syncs.
      await registry.giveGrant(conn.connectionKind, conn.id, {
        credential: {
          material: { accessToken: "rotated" },
          expiresAt: "never",
        },
      });
      expect(copies.syncs).toEqual([{ material: { accessToken: "rotated" } }]);
    } finally {
      close();
    }
  });
});

describe("disconnect takes back access at the platform", () => {
  async function connected(takeBack?: (grant: unknown, signal: AbortSignal) => Promise<void>) {
    const { ledger, close } = makeLedger();
    const { descriptor, userCredential } = makeCopiedGrant();
    const taken: unknown[] = [];
    const registry = new ConnectionRegistry({
      repository: ledger,
      backoff: { baseMs: 1, maxMs: 1 },
    });
    registry.register({
      ...descriptor,
      revoke: takesBackWith(async (grant, signal) => {
        // The connection still exists while the kind takes its access back.
        taken.push({ grant, existed: registry.find("fake-oauth-provider").length });
        await takeBack?.(grant, signal);
      }),
    });
    const conn = await registry.connect("fake-oauth-provider");
    await registry.giveGrant(conn.connectionKind, conn.id, {
      credential: userCredential(),
      account: {
        id: "octocat",
        name: "octocat",
        handle: "octocat",
      },
    });
    return { registry, conn, taken, close };
  }

  it("hands the kind the grant's material before the connection is deleted", async () => {
    const { registry, conn, taken, close } = await connected();
    try {
      expect(await registry.disconnect(conn.id)).toEqual({});
      expect(taken).toEqual([
        {
          grant: { material: { accessToken: "initial-user-token" } },
          existed: 1,
        },
      ]);
      expect(registry.find("fake-oauth-provider")).toHaveLength(0);
    } finally {
      close();
    }
  });

  it("gives a second disconnect the outcome of the one already running", async () => {
    let release: () => void = () => {};
    const unreachable = new Promise<void>((_, reject) => {
      release = () => reject(new Error("Slack is unreachable"));
    });
    unreachable.catch(() => {});
    const { registry, conn, taken, close } = await connected(() => unreachable);
    try {
      const first = registry.disconnect(conn.id);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const second = registry.disconnect(conn.id);
      await new Promise((resolve) => setTimeout(resolve, 5));
      release();
      const outcomes = await Promise.all([first, second]);
      expect(outcomes[0].notTakenBack).toBe("Slack is unreachable");
      expect(outcomes[1]).toEqual(outcomes[0]);
      // One operation, in its three tries.
      expect(taken).toHaveLength(3);
    } finally {
      close();
    }
  });

  it("tells a disconnect still running that Rome stopped", async () => {
    const { registry, conn, close } = await connected(() => new Promise<void>(() => {}));
    try {
      const ending = registry.disconnect(conn.id);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await registry.stopAll();
      await expect(ending).rejects.toThrow("Rome stopped before the disconnect finished.");
    } finally {
      close();
    }
  });

  it("runs a disconnect a stop cut short again at the next boot, and a disconnect meanwhile waits for it", async () => {
    const { db, close } = createTestDb();
    try {
      const { descriptor, copies, userCredential } = makeCopiedGrant();
      const registryA = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db),
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registryA.register(
        {
          ...descriptor,
          revoke: () => Effect.never,
        },
        {
          messaging: uncheckedAdapter({
            features: [],
            createClient: ({ credential: cred }) => makeFakeTalker(cred),
          }),
        },
      );
      copying(registryA, copies);
      const conn = await registryA.connect("fake-oauth-provider");
      await registryA.giveGrant(conn.connectionKind, conn.id, { credential: userCredential() });
      expect(conn.isUnlocked("chat")).toBe(true);
      const ending = registryA.disconnect(conn.id);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await registryA.stopAll();
      await expect(ending).rejects.toThrow("Rome stopped before the disconnect finished.");
      // The copies outside Rome went when the disconnect began.
      expect(copies.clears).toBe(1);

      const taken: unknown[] = [];
      let release: () => void = () => {};
      const answered = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { descriptor: again, copies: copiesB } = makeCopiedGrant();
      const registryB = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db),
        backoff: { baseMs: 1, maxMs: 1 },
      });
      let builds = 0;
      registryB.register(
        {
          ...again,
          revoke: takesBackWith(async ({ material }) => {
            taken.push(material);
            await answered;
          }),
        },
        {
          messaging: uncheckedAdapter({
            features: [],
            createClient: ({ credential: cred }) => {
              builds++;
              return makeFakeTalker(cred);
            },
          }),
        },
      );
      copying(registryB, copiesB);
      await registryB.load();
      registryB.startCapabilities();
      await registryB.getRepository().settled();
      expect(builds).toBe(0);
      const restored = registryB.get(conn.id);
      expect(restored?.grantState()).toBe("unauthorized");
      expect(restored?.isUnlocked("chat")).toBe(false);
      expect(copiesB.syncs).toEqual([]);
      await expect(
        registryB.giveGrant(conn.connectionKind, conn.id, { credential: userCredential() }),
      ).rejects.toThrow("is being disconnected");

      const second = registryB.disconnect(conn.id);
      release();
      expect(await second).toEqual({});
      expect(taken).toEqual([{ accessToken: "initial-user-token" }]);
      expect(registryB.find("fake-oauth-provider")).toHaveLength(0);
      expect(await registryB.grantOf(conn.id)).toBeNull();
    } finally {
      close();
    }
  });

  it("ends the connection without a warning when a later try takes the access back", async () => {
    let tries = 0;
    const { registry, conn, taken, close } = await connected(async () => {
      if (++tries === 1) throw new Error("Slack is unreachable");
    });
    try {
      expect(await registry.disconnect(conn.id)).toEqual({});
      expect(taken).toHaveLength(2);
      expect(registry.find("fake-oauth-provider")).toHaveLength(0);
    } finally {
      close();
    }
  });

  it("still ends the connection after three failed tries, and says why", async () => {
    const { registry, conn, taken, close } = await connected(async () => {
      throw new Error("Slack is unreachable");
    });
    try {
      expect(await registry.disconnect(conn.id)).toEqual({ notTakenBack: "Slack is unreachable" });
      expect(taken).toHaveLength(3);
      expect(registry.find("fake-oauth-provider")).toHaveLength(0);
    } finally {
      close();
    }
  });

  it("says taking back failed when the kind's error gives no reason", async () => {
    const { registry, conn, close } = await connected(async () => {
      throw new Error();
    });
    try {
      expect(await registry.disconnect(conn.id)).toEqual({
        notTakenBack: "the service gave no reason",
      });
    } finally {
      close();
    }
  });

  it("ends the connection when the kind does not answer within 6s in each try, says so, and stops the kind", async () => {
    const signals: AbortSignal[] = [];
    const { registry, conn, close } = await connected((_grant, signal) => {
      signals.push(signal);
      return new Promise<never>(() => {});
    });
    rs.useFakeTimers();
    try {
      const ended = registry.disconnect(conn.id);
      await rs.advanceTimersByTimeAsync(5_999);
      expect(signals.map((s) => s.aborted)).toEqual([false]);
      await rs.advanceTimersByTimeAsync(1);
      expect(signals.map((s) => s.aborted)).toEqual([true]);
      // Two more tries, 1 and 2 ms apart in this registry.
      await rs.advanceTimersByTimeAsync(12_003);
      expect(await ended).toEqual({ notTakenBack: "no answer within 6s" });
      expect(signals.map((s) => s.aborted)).toEqual([true, true, true]);
      expect(registry.find("fake-oauth-provider")).toHaveLength(0);
    } finally {
      rs.useRealTimers();
      close();
    }
  });

  it("takes back without waiting for a renewal a rejection started, whose late answer changes nothing", async () => {
    const { ledger, close } = makeLedger();
    const { descriptor, copies, userCredential } = makeCopiedGrant();
    let finishRenewal: (cred: Credential) => void = () => {};
    let renewing: () => void = () => {};
    const renewalStarted = new Promise<void>((resolve) => {
      renewing = resolve;
    });
    let talker: ReturnType<typeof makeFakeTalker> | undefined;
    const taken: unknown[] = [];
    const registry = new ConnectionRegistry({
      repository: ledger,
      backoff: { baseMs: 1, maxMs: 1 },
    });
    registry.register(
      {
        ...descriptor,
        renew: renewsWith(
          () =>
            new Promise((resolve) => {
              finishRenewal = resolve;
              renewing();
            }),
        ),
        revoke: takesBackWith(async ({ material }) => {
          taken.push(material);
        }),
      },
      {
        messaging: uncheckedAdapter({
          features: [],
          createClient({ credential: cred }) {
            talker = makeFakeTalker(cred);
            return talker;
          },
        }),
      },
    );
    copying(registry, copies);
    try {
      const conn = await registry.connect("fake-oauth-provider");
      await registry.giveGrant(conn.connectionKind, conn.id, { credential: userCredential() });
      talker?.state.fault?.(new CredentialRejected());
      await renewalStarted;
      const syncsBefore = copies.syncs.length;

      // No timer advances: the disconnect ends while the renewal still runs.
      expect(await registry.disconnect(conn.id)).toEqual({});
      expect(taken).toEqual([{ accessToken: "initial-user-token" }]);

      finishRenewal({ material: { accessToken: "renewed-token" }, expiresAt: "never" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(registry.find("fake-oauth-provider")).toHaveLength(0);
      expect(await ledger.grantOf(conn.id)).toBeNull();
      expect(copies.syncs).toHaveLength(syncsBefore);
    } finally {
      close();
    }
  });

  it("stops the connection's capabilities before the kind takes back its access", async () => {
    const { ledger, close } = makeLedger();
    const { descriptor, userCredential } = makeCopiedGrant();
    const events: string[] = [];
    const registry = new ConnectionRegistry({
      repository: ledger,
      backoff: { baseMs: 1, maxMs: 1 },
    });
    registry.register(
      {
        ...descriptor,
        revoke: takesBackWith(async () => {
          events.push("taken back");
        }),
      },
      {
        messaging: uncheckedAdapter({
          features: [],
          createClient: ({ credential: cred }) =>
            makeFakeTalker(cred, { stop: async () => void events.push("stopped") }),
        }),
      },
    );
    try {
      const conn = await registry.connect("fake-oauth-provider");
      await registry.giveGrant(conn.connectionKind, conn.id, { credential: userCredential() });
      expect(conn.isUnlocked("chat")).toBe(true);

      await registry.disconnect(conn.id);

      expect(events).toEqual(["stopped", "taken back"]);
    } finally {
      close();
    }
  });

  it("keeps a connection whose access it took back broken and stopped when the delete fails", async () => {
    const { ledger, close } = makeLedger();
    const { descriptor, userCredential } = makeCopiedGrant();
    let builds = 0;
    const registry = new ConnectionRegistry({
      repository: ledger,
      backoff: { baseMs: 1, maxMs: 1 },
    });
    registry.register(
      {
        ...descriptor,
        revoke: () => Effect.void,
      },
      {
        messaging: uncheckedAdapter({
          features: [],
          createClient({ credential: cred }) {
            builds++;
            return makeFakeTalker(cred);
          },
        }),
      },
    );
    try {
      const conn = await registry.connect("fake-oauth-provider");
      await registry.giveGrant(conn.connectionKind, conn.id, { credential: userCredential() });
      expect(builds).toBe(1);
      const remove = ledger.remove.bind(ledger);
      ledger.remove = () => {
        throw new Error("disk full");
      };

      await expect(registry.disconnect(conn.id)).rejects.toThrow("disk full");

      // The platform no longer honours the credential, so nothing uses it.
      expect(builds).toBe(1);
      expect(conn.isUnlocked("chat")).toBe(false);
      expect(conn.grantState()).not.toBe("authorized");
      // The guardian can disconnect again.
      ledger.remove = remove;
      await registry.disconnect(conn.id);
      expect(registry.find("fake-oauth-provider")).toHaveLength(0);
    } finally {
      close();
    }
  });

  function serviceTakenBackBy(
    takeBack: () => Promise<void>,
    scheme: Pick<Service, "signIn" | "renew">,
    stop: () => void,
  ) {
    const build = (cred: Credential) => ({ ...makeFakeActor(cred), close: Effect.sync(stop) });
    return { ...fakeService({ build }, scheme), revoke: () => Effect.promise(takeBack) };
  }

  async function withTransport(
    stop: () => Promise<void>,
    events: string[],
    actorStop?: () => void,
  ) {
    const { ledger, close } = makeLedger();
    const { descriptor, userScheme, userCredential } = makeCopiedGrant();
    const registry = new ConnectionRegistry({
      repository: ledger,
      backoff: { baseMs: 1, maxMs: 1 },
    });
    const takeBack = async () => {
      events.push("taken back");
    };
    registry.register(
      {
        ...descriptor,
        ...(actorStop
          ? serviceTakenBackBy(takeBack, userScheme, actorStop)
          : { revoke: takesBackWith(takeBack) }),
      },
      {
        messaging: uncheckedAdapter({
          features: [],
          createClient: ({ credential: cred }) => makeFakeTalker(cred, { stop }),
        }),
      },
    );
    const conn = await registry.connect("fake-oauth-provider");
    await registry.giveGrant(conn.connectionKind, conn.id, { credential: userCredential() });
    return { registry, conn, close };
  }

  it("waits for a transport's stop to drain before the kind takes back its access", async () => {
    const events: string[] = [];
    const { registry, conn, close } = await withTransport(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push("drained");
    }, events);
    try {
      await registry.disconnect(conn.id);
      expect(events).toEqual(["drained", "taken back"]);
    } finally {
      close();
    }
  });

  it("waits for a transport an earlier rebuild retired before the kind takes back its access", async () => {
    const events: string[] = [];
    let stops = 0;
    const { registry, conn, close } = await withTransport(async () => {
      stops++;
      if (stops === 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        events.push("retired drained");
      }
    }, events);
    try {
      // A new credential rebuilds the transport; the old one drains alone.
      const { userCredential } = makeCopiedGrant();
      await registry.giveGrant(conn.connectionKind, conn.id, {
        credential: {
          ...userCredential(),
          material: { accessToken: "renewed-user-token" },
        },
      });
      expect(stops).toBe(1);

      await registry.disconnect(conn.id);
      expect(events).toEqual(["retired drained", "taken back"]);
    } finally {
      close();
    }
  });

  it("stops every capability before waiting on any one of them", async () => {
    const events: string[] = [];
    const { registry, conn, close } = await withTransport(
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        events.push("chat drained");
      },
      events,
      () => {
        events.push("act stopped");
      },
    );
    try {
      await registry.disconnect(conn.id);
      // The act stops while the chat still drains, and both before the take-back.
      expect(events).toEqual(["act stopped", "chat drained", "taken back"]);
    } finally {
      close();
    }
  });

  it("takes back access after 5s when a transport never stops", async () => {
    const events: string[] = [];
    const { registry, conn, close } = await withTransport(
      () => new Promise<void>(() => {}),
      events,
    );
    rs.useFakeTimers();
    try {
      const ended = registry.disconnect(conn.id);
      await rs.advanceTimersByTimeAsync(4_999);
      expect(events).toEqual([]);
      await rs.advanceTimersByTimeAsync(1);
      expect(await ended).toEqual({});
      expect(events).toEqual(["taken back"]);
      expect(registry.find("fake-oauth-provider")).toHaveLength(0);
    } finally {
      rs.useRealTimers();
      close();
    }
  });
  it("answers within the apps' 30s request limit when neither a transport nor the platform answers", async () => {
    const { ledger, close } = makeLedger();
    const { descriptor, userCredential } = makeCopiedGrant();
    // Rome's own waits between tries: 1 and 2 s.
    const registry = new ConnectionRegistry({ repository: ledger });
    registry.register(
      {
        ...descriptor,
        revoke: () => Effect.never,
      },
      {
        messaging: uncheckedAdapter({
          features: [],
          createClient: ({ credential: cred }) =>
            makeFakeTalker(cred, { stop: () => new Promise(() => {}) }),
        }),
      },
    );
    const conn = await registry.connect("fake-oauth-provider");
    await registry.giveGrant(conn.connectionKind, conn.id, { credential: userCredential() });
    rs.useFakeTimers();
    try {
      let outcome: unknown;
      void registry.disconnect(conn.id).then((answer) => {
        outcome = answer;
      });
      await rs.advanceTimersByTimeAsync(26_000);
      expect(outcome).toEqual({ notTakenBack: "no answer within 6s" });
      expect(registry.find("fake-oauth-provider")).toHaveLength(0);
    } finally {
      rs.useRealTimers();
      close();
    }
  });
});

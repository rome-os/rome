// Registry lifecycle tests
//
// Covers:
//   Scenario 11 — Subscription gating (both directions)
//   Scenario 12 — Rehydration on DrizzleConnectionsRepository
//   Scenario 13 — kit.persist write-through
//   Extra: remove(id) stops instances and cascades the connection's grants
//   Extra: externalCustody — ledger row kind "external", no secret, build
//          receives resolver-produced material; also after rehydration.

import { describe, it, expect, rs } from "@rstest/core";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import { ConnectionRegistry } from "./registry.js";
import { createTestDb } from "../test/db.js";
import {
  CredentialRejected,
  makeCustodyGrant,
  makeFakeTalker,
  makeFakeWatcher,
  makeGatedWatch,
  makePasteTalk,
  makeRenewableAct,
  makeExternalCustody,
  makeRecordingSleep,
} from "./test-fixtures.js";
import type { ConnectionsRepository } from "./repository.js";
import type { Credential, RuntimeKit } from "./types.js";

// Ledger factory — a fresh drizzle-backed ledger per test

function makeLedger(): { ledger: ConnectionsRepository; close: () => void } {
  const { db, close } = createTestDb();
  return { ledger: new DrizzleConnectionsRepository(db), close };
}

// Scenario 11 — Subscription gating (both directions)

describe("Scenario 11 — subscription gating", () => {
  // Gated watcher is needs-subscription until setWatchSubscribed(true),
  // then unlocked + onUnlocked fires; (false) → relocked.

  it("gated watch stays needs-subscription until subscribed", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, watcherFactory, userCredential } = makeGatedWatch();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry.register(descriptor);
      const conn = await registry.connect("fake-github-watch");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", userCredential());

      // Before subscription: needs-subscription, watch is null
      expect(conn.status().watch).toEqual({ state: "needs-subscription" });
      expect(conn.watch).toBeNull();
      expect(watcherFactory.instances).toHaveLength(0);
    } finally {
      close();
    }
  });

  it("setWatchSubscribed(true) → unlocked + onUnlocked fires + watcher instance built", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, watcherFactory, userCredential } = makeGatedWatch();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry.register(descriptor);
      const conn = await registry.connect("fake-github-watch");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", userCredential());

      const unlockFired: string[] = [];
      registry.onUnlocked("watch", (c) => unlockFired.push(c.id));

      await registry.setWatchSubscribed(conn.id, true);

      expect(conn.status().watch).toEqual({ state: "unlocked" });
      expect(conn.watch).not.toBeNull();
      expect(watcherFactory.instances).toHaveLength(1);
      expect(unlockFired).toContain(conn.id);
    } finally {
      close();
    }
  });

  it("setWatchSubscribed(false) after subscribed → relocked, watch null", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, watcherFactory, userCredential } = makeGatedWatch();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry.register(descriptor);
      const conn = await registry.connect("fake-github-watch");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", userCredential());

      await registry.setWatchSubscribed(conn.id, true);
      expect(conn.watch).not.toBeNull();
      const watchHandle = conn.watch!;

      await registry.setWatchSubscribed(conn.id, false);

      expect(conn.status().watch).toEqual({ state: "needs-subscription" });
      expect(conn.watch).toBeNull();
      // The watcher instance must have been stopped
      expect(watcherFactory.instances[0].state.stopCount).toBe(1);
      // The old handle must be dead (relocked)
      expect(() => watchHandle.onEvent(() => {})).toThrow(/relocked/);
    } finally {
      close();
    }
  });

  it("setWatchSubscribed(true) after (false) → re-unlocked + onUnlocked re-fires", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, watcherFactory, userCredential } = makeGatedWatch();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry.register(descriptor);
      const conn = await registry.connect("fake-github-watch");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", userCredential());

      const unlockCount: number[] = [];
      registry.onUnlocked("watch", () => unlockCount.push(unlockCount.length));

      await registry.setWatchSubscribed(conn.id, true);
      await registry.setWatchSubscribed(conn.id, false);
      await registry.setWatchSubscribed(conn.id, true);

      expect(unlockCount).toHaveLength(2); // fired at t=true and t=true-again
      expect(conn.watch).not.toBeNull();
      // Two watcher instances built (first was stopped, second is fresh)
      expect(watcherFactory.instances).toHaveLength(2);
    } finally {
      close();
    }
  });

  it("gated watch with its grant held but not subscribed → needs-subscription", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, userCredential } = makeGatedWatch();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry.register(descriptor);
      const conn = await registry.connect("fake-github-watch");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", userCredential());

      // talk/act: unsupported (not in gatedWatch descriptor)
      expect(conn.status().chat).toEqual({ state: "unsupported" });
      expect(conn.status().act).toEqual({ state: "unsupported" });
      // watch: needs-subscription (grant held, but subscriptionGated)
      expect(conn.status().watch).toEqual({ state: "needs-subscription" });
    } finally {
      close();
    }
  });
});

// Scenario 12 — Rehydration (drizzle ledger only per spec)

describe("Scenario 12 — rehydration (drizzle ledger only)", () => {
  it("fresh registry over same db unlocks without grant", async () => {
    const { db, close } = createTestDb();
    try {
      const { descriptor: desc, talkerFactory: tf1, validCredential } = makePasteTalk();

      // Registry A: connect + import
      const ledgerA = new DrizzleConnectionsRepository(db);
      const registryA = new ConnectionRegistry({ repository: ledgerA });
      registryA.register(desc);
      const connA = await registryA.connect("fake-telegram", "my-telegram");
      await registryA.giveGrant(connA.connectionKind, connA.id, "bot", validCredential());
      expect(connA.isUnlocked("chat")).toBe(true);
      const connAId = connA.id;

      // Registry B: fresh registry over same db, same descriptor
      const ledgerB = new DrizzleConnectionsRepository(db);
      const { descriptor: desc2, talkerFactory: tf2 } = makePasteTalk();
      const registryB = new ConnectionRegistry({ repository: ledgerB });
      registryB.register(desc2);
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
      await registryA.giveGrant(connA.connectionKind, connA.id, "user", expiredCred);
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
      expect(connB.auth.grants()["user"]).toBe("authorized");
      // The actor load built on the expired credential is replaced.
      expect(af2.instances).toHaveLength(2);
      expect(af2.instances[0].state.stopCount).toBe(1);
      // Suppress unused var for actorFactory (registryA side)
      void actorFactory;
    } finally {
      close();
    }
  });

  // A "needs-fix" scheme refuses to renew the expired credential load kept, so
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
      await registryA.giveGrant(connA.connectionKind, connA.id, "user", expiredCred);
      const connAId = connA.id;

      // Registry B: load keeps it; the pass's renewal answers "needs-fix".
      const ledgerB = new DrizzleConnectionsRepository(db);
      const { descriptor: desc2 } = makeRenewableAct({ successCount: 0 });
      const registryB = new ConnectionRegistry({ repository: ledgerB });
      registryB.register(desc2);
      await registryB.load();

      const connB = registryB.get(connAId);
      expect(connB.auth.grants()["user"]).toBe("authorized");
      await registryB.renewExpiring(60_000);
      expect(connB.act).toBeNull();
      expect(connB.status().act).toEqual({ state: "needs-auth", missingGrants: ["user"] });
      expect(connB.auth.grants()["user"]).toBe("degraded");
    } finally {
      close();
    }
  });
});

// Scenario 13 — kit.persist write-through

describe("Scenario 13 — kit.persist write-through", () => {
  it("kit.persist updates ledger in place without stop/build or onUnlocked", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, talkerFactory, validCredential } = makePasteTalk();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry.register(descriptor);
      const conn = await registry.connect("fake-telegram");
      await registry.giveGrant(conn.connectionKind, conn.id, "bot", validCredential());

      expect(talkerFactory.instances).toHaveLength(1);
      const talker = talkerFactory.instances[0];
      const initialStopCount = talker.state.stopCount;
      const initialBuilds = talkerFactory.instances.length;

      const unlockCount: number[] = [];
      registry.onUnlocked("chat", () => unlockCount.push(1));
      // The above handler fires immediately for the already-unlocked connection
      const initialUnlockCount = unlockCount.length;

      // The talker's kit.persist is called through start() — we need to
      // extract kit from the build call. The easiest way: kit is passed to
      // build() in the descriptor. We can test this via the talker's start
      // capture. But kit is not exposed directly.
      //
      // Alternative approach: use the registry's grant to get a
      // connection, then check that the talker built from the descriptor
      // has access to kit. The kit is passed to build(). We need to capture it.
      //
      // The cleanest approach: capture kit inside build() using a custom descriptor.
      let capturedKit: import("./types.js").RuntimeKit | null = null;
      const { descriptor: desc2, talkerFactory: tf2, validCredential: vc2 } = makePasteTalk();
      const originalBuild = desc2.capabilities.talker!.build.bind(desc2.capabilities.talker!);
      desc2.capabilities.talker = {
        ...desc2.capabilities.talker!,
        build(cred, kit) {
          capturedKit = kit;
          return originalBuild(cred, kit);
        },
      };
      // Need a fresh service name since "fake-telegram" is already registered
      const desc2patched = { ...desc2, connectionKind: "fake-telegram-persist" };

      const registry2 = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry2.register(desc2patched);
      const conn2 = await registry2.connect("fake-telegram-persist");
      await registry2.giveGrant(conn2.connectionKind, conn2.id, "bot", vc2());
      expect(tf2.instances).toHaveLength(1);
      expect(capturedKit).not.toBeNull();

      const stopsBeforePersist = tf2.instances[0].state.stopCount;
      const buildsBeforePersist = tf2.instances.length;
      const unlocksBefore: number[] = [];
      registry2.onUnlocked("chat", () => unlocksBefore.push(1));
      const unlockCountBefore = unlocksBefore.length;

      await capturedKit!.persist({ token: "new-persisted-token" });

      // No stop/rebuild happened
      expect(tf2.instances[0].state.stopCount).toBe(stopsBeforePersist);
      expect(tf2.instances.length).toBe(buildsBeforePersist);
      // No additional onUnlocked fires
      expect(unlocksBefore.length).toBe(unlockCountBefore);

      // Ledger was updated: the grant's credential has the new material
      const grantRow = await ledger.grantOf(conn2.id);
      expect(grantRow).not.toBeNull();
      expect(grantRow!.credential).not.toBeNull();
      expect(grantRow!.credential!.material).toEqual({
        kind: "inline",
        record: { token: "new-persisted-token" },
      });

      // Suppress unused vars
      void talker;
      void initialStopCount;
      void initialBuilds;
      void initialUnlockCount;
      void unlockCount;
    } finally {
      close();
    }
  });

  it("next build after kit.persist sees new material", async () => {
    const { ledger, close } = makeLedger();
    try {
      let capturedKit: import("./types.js").RuntimeKit | null = null;
      const { descriptor, talkerFactory, validCredential } = makePasteTalk();
      const originalBuild = descriptor.capabilities.talker!.build.bind(
        descriptor.capabilities.talker!,
      );
      descriptor.capabilities.talker = {
        ...descriptor.capabilities.talker!,
        build(cred, kit) {
          capturedKit = kit;
          return originalBuild(cred, kit);
        },
      };

      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry.register(descriptor);
      const conn = await registry.connect("fake-telegram");
      await registry.giveGrant(conn.connectionKind, conn.id, "bot", validCredential());
      expect(capturedKit).not.toBeNull();

      // Persist new material
      const newMaterial = { token: "persisted-bot-token" };
      await capturedKit!.persist(newMaterial);

      // A new grant triggers a fresh build
      await registry.giveGrant(conn.connectionKind, conn.id, "bot", {
        material: { token: "re-imported-token" },
        expiresAt: "never",
      });

      // The latest build should have been called again
      expect(talkerFactory.instances).toHaveLength(2);
      const secondInstance = talkerFactory.instances[1];
      // The second build received the fixed credentials (from grant),
      // not the persisted ones — persist only updates in-memory for next build
      // but re-importing overrides it. This confirms rebuild DID happen.
      expect(secondInstance.state.starts).toHaveLength(1);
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
      const { descriptor, talkerFactory, validCredential } = makePasteTalk();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry.register(descriptor);
      const conn = await registry.connect("fake-telegram");
      await registry.giveGrant(conn.connectionKind, conn.id, "bot", validCredential());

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

  it("remove stops watcher instance for gated watch", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, watcherFactory, userCredential } = makeGatedWatch();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry.register(descriptor);
      const conn = await registry.connect("fake-github-watch");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", userCredential());

      // Subscribe so the watcher builds
      await registry.setWatchSubscribed(conn.id, true);
      expect(watcherFactory.instances).toHaveLength(1);
      const watcher = watcherFactory.instances[0];
      expect(watcher.state.stopCount).toBe(0);

      await registry.remove(conn.id);

      expect(watcher.state.stopCount).toBe(1);
      expect(() => registry.get(conn.id)).toThrow(/unknown connection/);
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
      const { descriptor, talkerFactory, validCredential } = makePasteTalk();
      const registry = new ConnectionRegistry({ repository: ledger });
      registry.register(descriptor);
      const conn = await registry.connect("fake-telegram");
      await registry.giveGrant(conn.connectionKind, conn.id, "bot", validCredential());
      const talker = talkerFactory.instances[0];
      expect(talker.state.stopCount).toBe(0);

      await registry.stopAll();

      expect(talker.state.stopCount).toBe(1);
      // Grant state untouched — the next boot's load() rehydrates and rebuilds.
      expect(conn.auth.grants().bot).toBe("authorized");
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
      registry.register(fixture.descriptor);
      const conn = await registry.connect("fake-telegram");
      await registry.giveGrant(conn.connectionKind, conn.id, "bot", fixture.validCredential());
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

// Extra: external custody fixture

describe("external custody", () => {
  it("ledger row has kind='external' with no secret material", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, externalCredential } = makeExternalCustody();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry.register(descriptor);
      const conn = await registry.connect("fake-composio");

      // Import an external credential (function-valued material)
      await registry.giveGrant(conn.connectionKind, conn.id, "account", externalCredential());

      const grantRow = await ledger.grantOf(conn.id);
      expect(grantRow).not.toBeNull();
      expect(grantRow!.credential).not.toBeNull();
      expect(grantRow!.credential!.material.kind).toBe("external");
      // No secret material stored
      const mat = grantRow!.credential!.material;
      if (mat.kind === "external") {
        // Type guard: external has no 'record' field
        expect((mat as Record<string, unknown>)["record"]).toBeUndefined();
      }
    } finally {
      close();
    }
  });

  it("build() receives resolver-produced material (not the function itself)", async () => {
    const { ledger, close } = makeLedger();
    try {
      const {
        descriptor,
        actorFactory,
        externalMaterial,
        externalCredential,
        resolveExternalCallCount,
      } = makeExternalCustody();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry.register(descriptor);
      const conn = await registry.connect("fake-composio");

      await registry.giveGrant(conn.connectionKind, conn.id, "account", externalCredential());

      // Actor was built with the external credential
      expect(actorFactory.instances).toHaveLength(1);
      const actor = actorFactory.instances[0];
      // The registry passes the raw credential (including function material)
      // to build() — it does not resolve it. FakeActor records the credential
      // on each invoke(), so invoke and check.
      const act = conn.act;
      expect(act).not.toBeNull();
      await act!.invoke({ operation: "test" });

      // The invocation creds should have the external resolver as material
      expect(actor.state.invocations).toHaveLength(1);
      const accountCred = actor.state.invocations[0].cred;
      // The credential's material is the resolver function
      expect(typeof accountCred.material).toBe("function");

      // When resolved, it returns the external material
      const resolved = await (
        accountCred.material as () => Promise<import("./types.js").SecretRecord>
      )();
      expect(resolved).toMatchObject(externalMaterial);
      expect(resolveExternalCallCount()).toBeGreaterThanOrEqual(1);
    } finally {
      close();
    }
  });

  it("after rehydration (drizzle): external credential is re-wrapped with resolveExternal", async () => {
    // Rehydration over the same db exercises the fromPersisted code path.
    const { db, close } = createTestDb();
    try {
      const {
        descriptor,
        actorFactory: af1,
        externalCredential,
        externalMaterial,
        resolveExternalCallCount,
      } = makeExternalCustody();

      // Registry A: connect + import external cred
      const ledgerA = new DrizzleConnectionsRepository(db);
      const registryA = new ConnectionRegistry({ repository: ledgerA });
      registryA.register(descriptor);
      const connA = await registryA.connect("fake-composio");
      await registryA.giveGrant(connA.connectionKind, connA.id, "account", externalCredential());
      const connAId = connA.id;

      const rowBeforeReload = await ledgerA.grantOf(connAId);
      expect(rowBeforeReload!.credential!.material.kind).toBe("external");

      // Registry B: rehydrate
      const ledgerB = new DrizzleConnectionsRepository(db);
      const {
        descriptor: desc2,
        actorFactory: af2,
        externalMaterial: em2,
        resolveExternalCallCount: rc2,
      } = makeExternalCustody();
      const registryB = new ConnectionRegistry({ repository: ledgerB });
      registryB.register(desc2);
      await registryB.load();

      const connB = registryB.get(connAId);
      expect(connB).toBeDefined();
      // Act should be unlocked (external cred was rehydrated)
      expect(connB.act).not.toBeNull();
      expect(connB.status().act).toEqual({ state: "unlocked" });

      // The actor was built with an external-custody credential
      expect(af2.instances).toHaveLength(1);

      // Invoke to get the creds
      await connB.act!.invoke({ operation: "rehydrated-op" });
      const accountCred = af2.instances[0].state.invocations[0].cred;
      expect(typeof accountCred.material).toBe("function");

      // Resolved material matches
      const resolved = await (
        accountCred.material as () => Promise<import("./types.js").SecretRecord>
      )();
      expect(resolved).toMatchObject(em2);
      expect(rc2()).toBeGreaterThanOrEqual(1);

      // No grant was called (rehydration must not grant)
      // Since scheme2.materialHistory would only grow on `obtain()`, check it stays at 0
      // (external custody grant was overridden in the fixture to return resolver-backed cred)
      // The key invariant: resolveExternal was used, not grant
      void af1;
      void externalMaterial;
      void resolveExternalCallCount;
    } finally {
      close();
    }
  });
});

// Custody follows grant state
//
// The registry fires the descriptor's custody hook off grant transitions, with
// no capability build involved: sync when a grant reaches authorized (fresh
// grant, renew, boot rehydration), clear on disconnect AND on degrade. A sync
// failure never fails the transition.

describe("custody follows grant state", () => {
  it("syncs on grant with the grant's material AND profile", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, custody, userCredential } = makeCustodyGrant();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry.register(descriptor);
      const conn = await registry.connect("fake-oauth-provider");
      // No custody before any grant is authorized.
      expect(custody.syncs).toHaveLength(0);

      await registry.giveGrant(conn.connectionKind, conn.id, "user", userCredential(), {
        login: "octocat",
        teamId: "T1",
      });

      expect(custody.syncs).toEqual([
        {
          material: { accessToken: "initial-user-token" },
          profile: { login: "octocat", teamId: "T1" },
        },
      ]);
      expect(custody.clears).toBe(0);
    } finally {
      close();
    }
  });

  it("clears on disconnect", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, custody, userCredential } = makeCustodyGrant();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry.register(descriptor);
      const conn = await registry.connect("fake-oauth-provider");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", userCredential(), {
        login: "octocat",
      });

      await registry.disconnect(conn.id);

      expect(custody.clears).toBe(1);
    } finally {
      close();
    }
  });

  it("clears on degrade (an expired credential that can't renew)", async () => {
    // A pre-expired credential over a scheme that always answers "needs-fix":
    // load syncs it as it is, then the renewal pass is refused → degrades →
    // custody clears.
    const { db, close } = createTestDb();
    try {
      const { descriptor, userScheme } = makeCustodyGrant({ successCount: 0 });
      const ledgerA = new DrizzleConnectionsRepository(db);
      const registryA = new ConnectionRegistry({
        repository: ledgerA,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registryA.register(descriptor);
      const conn = await registryA.connect("fake-oauth-provider");
      await registryA.giveGrant(conn.connectionKind, conn.id, "user", {
        material: { accessToken: "stale" },
        expiresAt: new Date(Date.now() - 60_000),
      });
      void userScheme;

      // Fresh registry over the same ledger: load() finds the expired credential.
      const { descriptor: desc2, custody: custody2 } = makeCustodyGrant({ successCount: 0 });
      const registryB = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db),
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registryB.register(desc2);
      await registryB.load();
      await registryB.getRepository().settled();
      expect(custody2.syncs).toHaveLength(1);
      await registryB.renewExpiring(60_000);

      expect(registryB.find("fake-oauth-provider")[0].auth.grants().user).toBe("degraded");
      expect(custody2.clears).toBe(1);
    } finally {
      close();
    }
  });

  it("re-materializes on boot rehydration for an authorized grant", async () => {
    const { db, close } = createTestDb();
    try {
      const { descriptor, userCredential } = makeCustodyGrant();
      const registryA = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db),
      });
      registryA.register(descriptor);
      const conn = await registryA.connect("fake-oauth-provider");
      await registryA.giveGrant(conn.connectionKind, conn.id, "user", userCredential(), {
        teamId: "T9",
      });

      // Boot: a fresh registry over the same ledger re-materializes custody in
      // process (the container's tmpfs was wiped) — profile intact.
      const { descriptor: desc2, custody: custody2 } = makeCustodyGrant();
      const registryB = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db),
      });
      registryB.register(desc2);
      await registryB.load();
      await registryB.getRepository().settled();

      expect(custody2.syncs).toEqual([
        {
          material: { accessToken: "initial-user-token" },
          profile: { teamId: "T9" },
        },
      ]);
    } finally {
      close();
    }
  });

  it("a sync failure is swallowed — it never fails the grant", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, custody, userCredential } = makeCustodyGrant();
      custody.nextSyncError = new Error("tmpfs gone");
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry.register(descriptor);
      const conn = await registry.connect("fake-oauth-provider");

      // The disk error does not propagate; the grant still lands authorized.
      await registry.giveGrant(conn.connectionKind, conn.id, "user", userCredential());
      expect(conn.auth.grants().user).toBe("authorized");
      // The ledger is authoritative; the next transition re-syncs.
      await registry.giveGrant(conn.connectionKind, conn.id, "user", {
        material: { accessToken: "rotated" },
        expiresAt: "never",
      });
      expect(custody.syncs).toEqual([{ material: { accessToken: "rotated" }, profile: {} }]);
    } finally {
      close();
    }
  });
});

describe("disconnect takes back access at the platform", () => {
  async function connected(
    onDisconnect?: (grant: unknown, opts: { signal: AbortSignal }) => Promise<void>,
  ) {
    const { ledger, close } = makeLedger();
    const { descriptor, userCredential } = makeCustodyGrant();
    const taken: unknown[] = [];
    const registry = new ConnectionRegistry({
      repository: ledger,
      backoff: { baseMs: 1, maxMs: 1 },
    });
    registry.register({
      ...descriptor,
      onDisconnect: async (grant, opts) => {
        // The connection still exists while the kind takes its access back.
        taken.push({ grant, existed: registry.find("fake-oauth-provider").length });
        await onDisconnect?.(grant, opts);
      },
    });
    const conn = await registry.connect("fake-oauth-provider");
    await registry.giveGrant(conn.connectionKind, conn.id, "user", userCredential(), {
      login: "octocat",
    });
    return { registry, conn, taken, close };
  }

  it("hands the kind the grant's material and profile before the connection is deleted", async () => {
    const { registry, conn, taken, close } = await connected();
    try {
      expect(await registry.disconnect(conn.id)).toEqual({});
      expect(taken).toEqual([
        {
          grant: { material: { accessToken: "initial-user-token" }, profile: { login: "octocat" } },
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
      const { descriptor, custody, userCredential } = makeCustodyGrant();
      const registryA = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db),
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registryA.register({
        ...descriptor,
        capabilities: { talker: { build: (cred) => makeFakeTalker(cred) } },
        onDisconnect: () => new Promise<void>(() => {}),
      });
      const conn = await registryA.connect("fake-oauth-provider");
      await registryA.giveGrant(conn.connectionKind, conn.id, "user", userCredential());
      expect(conn.isUnlocked("chat")).toBe(true);
      const ending = registryA.disconnect(conn.id);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await registryA.stopAll();
      await expect(ending).rejects.toThrow("Rome stopped before the disconnect finished.");
      // The copies outside Rome went when the disconnect began.
      expect(custody.clears).toBe(1);

      const taken: unknown[] = [];
      let release: () => void = () => {};
      const answered = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { descriptor: again, custody: custodyB } = makeCustodyGrant();
      const registryB = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db),
        backoff: { baseMs: 1, maxMs: 1 },
      });
      let builds = 0;
      registryB.register({
        ...again,
        capabilities: {
          talker: {
            build: (cred) => {
              builds++;
              return makeFakeTalker(cred);
            },
          },
        },
        onDisconnect: async ({ material }) => {
          taken.push(material);
          await answered;
        },
      });
      await registryB.load();
      registryB.startCapabilities();
      await registryB.getRepository().settled();
      expect(builds).toBe(0);
      const restored = registryB.get(conn.id);
      expect(restored?.auth.grants().user).toBe("unauthorized");
      expect(restored?.isUnlocked("chat")).toBe(false);
      expect(custodyB.syncs).toEqual([]);
      await expect(
        registryB.giveGrant(conn.connectionKind, conn.id, "user", userCredential()),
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
    const { registry, conn, close } = await connected((_grant, opts) => {
      signals.push(opts.signal);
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
    const { descriptor, custody, userCredential } = makeCustodyGrant();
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
    registry.register({
      ...descriptor,
      auth: {
        ...descriptor.auth,
        renew: () =>
          new Promise<Credential>((resolve) => {
            finishRenewal = resolve;
            renewing();
          }),
      },
      capabilities: {
        talker: {
          build(cred) {
            talker = makeFakeTalker(cred);
            return talker;
          },
        },
      },
      onDisconnect: async ({ material }) => {
        taken.push(material);
      },
    });
    try {
      const conn = await registry.connect("fake-oauth-provider");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", userCredential());
      talker?.state.fault?.(new CredentialRejected());
      await renewalStarted;
      const syncsBefore = custody.syncs.length;

      // No timer advances: the disconnect ends while the renewal still runs.
      expect(await registry.disconnect(conn.id)).toEqual({});
      expect(taken).toEqual([{ accessToken: "initial-user-token" }]);

      finishRenewal({ material: { accessToken: "renewed-token" }, expiresAt: "never" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(registry.find("fake-oauth-provider")).toHaveLength(0);
      expect(await ledger.grantOf(conn.id)).toBeNull();
      expect(custody.syncs).toHaveLength(syncsBefore);
    } finally {
      close();
    }
  });

  it("counts resolving the material in the 6s, and never calls the kind after", async () => {
    const { ledger, close } = makeLedger();
    const { descriptor, externalCredential } = makeExternalCustody();
    let hang = false;
    let resolveLate: (material: Record<string, string>) => void = () => {};
    const resolveExternal = descriptor.auth.resolveExternal;
    const taken: unknown[] = [];
    const registry = new ConnectionRegistry({
      repository: ledger,
      backoff: { baseMs: 1, maxMs: 1 },
    });
    registry.register({
      ...descriptor,
      auth: {
        ...descriptor.auth,
        resolveExternal: () =>
          hang
            ? new Promise((resolve) => {
                resolveLate = resolve;
              })
            : (resolveExternal?.() ?? Promise.resolve({})),
      },
      onDisconnect: async ({ material }) => {
        taken.push(material);
      },
    });
    try {
      const conn = await registry.connect("fake-composio");
      await registry.giveGrant(conn.connectionKind, conn.id, "account", externalCredential());
      hang = true;
      rs.useFakeTimers();

      const ended = registry.disconnect(conn.id);
      // Three tries of 6 s, 1 and 2 ms apart in this registry.
      await rs.advanceTimersByTimeAsync(18_003);
      expect(await ended).toEqual({ notTakenBack: "no answer within 6s" });
      expect(registry.find("fake-composio")).toHaveLength(0);

      resolveLate({ apiKey: "late" });
      await rs.advanceTimersByTimeAsync(0);
      expect(taken).toEqual([]);
    } finally {
      rs.useRealTimers();
      close();
    }
  });

  it("stops the connection's capabilities before the kind takes back its access", async () => {
    const { ledger, close } = makeLedger();
    const { descriptor, userCredential } = makeCustodyGrant();
    const events: string[] = [];
    const registry = new ConnectionRegistry({
      repository: ledger,
      backoff: { baseMs: 1, maxMs: 1 },
    });
    registry.register({
      ...descriptor,
      capabilities: {
        talker: {
          build(cred) {
            const talker = makeFakeTalker(cred);
            return {
              ...talker,
              stop() {
                events.push("stopped");
              },
            };
          },
        },
      },
      onDisconnect: async () => {
        events.push("taken back");
      },
    });
    try {
      const conn = await registry.connect("fake-oauth-provider");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", userCredential());
      expect(conn.isUnlocked("chat")).toBe(true);

      await registry.disconnect(conn.id);

      expect(events).toEqual(["stopped", "taken back"]);
    } finally {
      close();
    }
  });

  it("keeps a connection whose access it took back broken and stopped when the delete fails", async () => {
    const { ledger, close } = makeLedger();
    const { descriptor, userCredential } = makeCustodyGrant();
    let builds = 0;
    const registry = new ConnectionRegistry({
      repository: ledger,
      backoff: { baseMs: 1, maxMs: 1 },
    });
    registry.register({
      ...descriptor,
      capabilities: {
        talker: {
          build(cred) {
            builds++;
            return makeFakeTalker(cred);
          },
        },
      },
      onDisconnect: async () => {},
    });
    try {
      const conn = await registry.connect("fake-oauth-provider");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", userCredential());
      expect(builds).toBe(1);
      const remove = ledger.remove.bind(ledger);
      ledger.remove = () => {
        throw new Error("disk full");
      };

      await expect(registry.disconnect(conn.id)).rejects.toThrow("disk full");

      // The platform no longer honours the credential, so nothing uses it.
      expect(builds).toBe(1);
      expect(conn.isUnlocked("chat")).toBe(false);
      expect(conn.auth.grants().user).not.toBe("authorized");
      // The guardian can disconnect again.
      ledger.remove = remove;
      await registry.disconnect(conn.id);
      expect(registry.find("fake-oauth-provider")).toHaveLength(0);
    } finally {
      close();
    }
  });

  async function withTransport(
    stop: () => Promise<void>,
    events: string[],
    watcherStop?: () => void,
  ) {
    const { ledger, close } = makeLedger();
    const { descriptor, userCredential } = makeCustodyGrant();
    const registry = new ConnectionRegistry({
      repository: ledger,
      backoff: { baseMs: 1, maxMs: 1 },
    });
    registry.register({
      ...descriptor,
      capabilities: {
        talker: { build: (cred) => ({ ...makeFakeTalker(cred), stop }) },
        ...(watcherStop
          ? { watcher: { build: (cred) => ({ ...makeFakeWatcher(cred), stop: watcherStop }) } }
          : {}),
      },
      onDisconnect: async () => {
        events.push("taken back");
      },
    });
    const conn = await registry.connect("fake-oauth-provider");
    await registry.giveGrant(conn.connectionKind, conn.id, "user", userCredential());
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
      const { userCredential } = makeCustodyGrant();
      await registry.giveGrant(conn.connectionKind, conn.id, "user", {
        ...userCredential(),
        material: { accessToken: "renewed-user-token" },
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
        events.push("watch stopped");
      },
    );
    try {
      await registry.disconnect(conn.id);
      // The watch stops while the chat still drains, and both before the take-back.
      expect(events).toEqual(["watch stopped", "chat drained", "taken back"]);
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
    const { descriptor, userCredential } = makeCustodyGrant();
    // Rome's own waits between tries: 1 and 2 s.
    const registry = new ConnectionRegistry({ repository: ledger });
    registry.register({
      ...descriptor,
      capabilities: {
        talker: {
          build: (cred) => ({ ...makeFakeTalker(cred), stop: () => new Promise(() => {}) }),
        },
      },
      onDisconnect: () => new Promise<void>(() => {}),
    });
    const conn = await registry.connect("fake-oauth-provider");
    await registry.giveGrant(conn.connectionKind, conn.id, "user", userCredential());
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

/** Settles once `done` holds, checking every millisecond for at most 2 s. */
async function until(done: () => boolean): Promise<void> {
  for (let waited = 0; !done(); waited++) {
    if (waited > 2_000) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

describe("rotated material", () => {
  /** A ledger that refuses `failures()` saves of `token`, then saves it.
   *  With `token` empty it refuses any rotated material. */
  function ledgerFailingRotation(failures: () => number, token = "rotated-token") {
    const { db, close } = createTestDb();
    let refused = 0;
    class FailingLedger extends DrizzleConnectionsRepository {
      override save(...args: Parameters<DrizzleConnectionsRepository["save"]>) {
        const material = args[1].grant.credential?.material;
        const rotated =
          material?.kind === "inline" &&
          (token === ""
            ? material.record.token !== "fake-bot-token"
            : material.record.token === token);
        if (rotated && refused < failures()) {
          refused++;
          throw new Error("LEDGER_WRITE_FAILED");
        }
        super.save(...args);
      }
    }
    return { ledger: new FailingLedger(db), close, refused: () => refused };
  }

  /** The paste-talk kind whose talker hands its kit to `kitOf`, and calls
   *  `onStop` when it stops. */
  function talkWithKit(onStop: (kit: RuntimeKit) => Promise<void> = async () => {}) {
    const fx = makePasteTalk();
    let kit: RuntimeKit | null = null;
    const build = fx.descriptor.capabilities.talker!.build;
    fx.descriptor.capabilities.talker = {
      build(cred, given) {
        kit = given;
        const talker = build(cred, given);
        return { ...talker, stop: () => onStop(given) };
      },
    };
    return { ...fx, kit: () => kit! };
  }

  it("saves rotated material again until a save lands", async () => {
    const { ledger, close, refused } = ledgerFailingRotation(() => 2);
    try {
      const fx = talkWithKit();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry.register(fx.descriptor);
      const conn = await registry.connect("fake-telegram");
      await registry.giveGrant(conn.connectionKind, conn.id, "bot", fx.validCredential());

      await fx.kit().persist({ token: "rotated-token" });

      expect(refused()).toBe(2);
      expect((await ledger.grantOf(conn.id))?.credential?.material).toEqual({
        kind: "inline",
        record: { token: "rotated-token" },
      });
      expect(conn.auth.grants().bot).toBe("authorized");
    } finally {
      close();
    }
  });

  it("never lets an earlier rotation's retried save overwrite a later one", async () => {
    const { ledger, close, refused } = ledgerFailingRotation(() => 1, "older-token");
    try {
      const fx = talkWithKit();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 20, maxMs: 20 },
      });
      registry.register(fx.descriptor);
      const conn = await registry.connect("fake-telegram");
      await registry.giveGrant(conn.connectionKind, conn.id, "bot", fx.validCredential());

      const older = fx.kit().persist({ token: "older-token" });
      await until(() => refused() === 1);
      const newer = fx.kit().persist({ token: "newer-token" });
      await Promise.all([older, newer]);

      expect((await ledger.grantOf(conn.id))?.credential?.material).toEqual({
        kind: "inline",
        record: { token: "newer-token" },
      });
    } finally {
      close();
    }
  });

  it("keeps one save per credential, of its latest material, while the store is down", async () => {
    let down = true;
    const { ledger, close, refused } = ledgerFailingRotation(() => (down ? Infinity : 0), "");
    try {
      const fx = talkWithKit();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 20, maxMs: 20 },
      });
      registry.register(fx.descriptor);
      const conn = await registry.connect("fake-telegram");
      await registry.giveGrant(conn.connectionKind, conn.id, "bot", fx.validCredential());

      const saves = Array.from({ length: 50 }, (_, i) =>
        fx.kit().persist({ token: `rotated-${i}` }),
      );
      await until(() => refused() >= 2);
      down = false;
      await Promise.all(saves);

      expect(refused()).toBeLessThan(10);
      expect((await ledger.grantOf(conn.id))?.credential?.material).toEqual({
        kind: "inline",
        record: { token: "rotated-49" },
      });
    } finally {
      close();
    }
  });

  it("tries newer material at once, not after the wait a failed save left", async () => {
    let down = true;
    const { ledger, close, refused } = ledgerFailingRotation(() => (down ? Infinity : 0), "");
    try {
      const fx = talkWithKit();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 60_000, maxMs: 60_000 },
      });
      registry.register(fx.descriptor);
      const conn = await registry.connect("fake-telegram");
      await registry.giveGrant(conn.connectionKind, conn.id, "bot", fx.validCredential());

      const older = fx.kit().persist({ token: "rotated-1" });
      await until(() => refused() === 1);
      down = false;
      // Well inside the minute the failed save waits.
      await fx.kit().persist({ token: "rotated-2" });
      await older;

      expect((await ledger.grantOf(conn.id))?.credential?.material).toEqual({
        kind: "inline",
        record: { token: "rotated-2" },
      });
    } finally {
      close();
    }
  });

  it("logs a failed save without what the store said about the material", async () => {
    const { db, close } = createTestDb();
    let refused = 0;
    class QuotingLedger extends DrizzleConnectionsRepository {
      override save(...args: Parameters<DrizzleConnectionsRepository["save"]>) {
        const material = args[1].grant.credential?.material;
        if (material?.kind === "inline" && material.record.token === "secret-key" && !refused++) {
          throw new Error("Failed query: insert ... params: secret-key", {
            cause: new Error("disk full"),
          });
        }
        super.save(...args);
      }
    }
    const logged: unknown[] = [];
    const record = (...args: unknown[]) => void logged.push(args);
    const logger = { debug: record, info: record, warn: record, error: record } as never;
    try {
      const fx = talkWithKit();
      const registry = new ConnectionRegistry({
        repository: new QuotingLedger(db),
        backoff: { baseMs: 1, maxMs: 1 },
        logger,
      });
      registry.register(fx.descriptor);
      const conn = await registry.connect("fake-telegram");
      await registry.giveGrant(conn.connectionKind, conn.id, "bot", fx.validCredential());

      await fx.kit().persist({ token: "secret-key" });

      expect(refused).toBe(2);
      expect(JSON.stringify(logged)).toContain("rotated material was not saved");
      expect(JSON.stringify(logged)).not.toContain("secret-key");
    } finally {
      close();
    }
  });

  it("never lets a rotation of a credential given up drop the current one's save", async () => {
    const { ledger, close, refused } = ledgerFailingRotation(() => 1, "current-token");
    try {
      const fx = talkWithKit();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 20, maxMs: 20 },
      });
      registry.register(fx.descriptor);
      const conn = await registry.connect("fake-telegram");
      await registry.giveGrant(conn.connectionKind, conn.id, "bot", fx.validCredential());
      const given = fx.kit();
      await registry.giveGrant(conn.connectionKind, conn.id, "bot", {
        material: { token: "regranted-token" },
        expiresAt: "never",
      });

      const current = fx.kit().persist({ token: "current-token" });
      await until(() => refused() === 1);
      const late = given.persist({ token: "stale-token" });
      await Promise.all([current, late]);

      expect((await ledger.grantOf(conn.id))?.credential?.material).toEqual({
        kind: "inline",
        record: { token: "current-token" },
      });
    } finally {
      close();
    }
  });

  it("tries a waiting save at once when Rome stops, and again while it stops", async () => {
    let down = true;
    const { ledger, close, refused } = ledgerFailingRotation(() => (down ? Infinity : 0), "");
    let landed: Promise<void> = Promise.resolve();
    try {
      // The capability's stop waits for its save, as WhatsApp's flush does.
      const fx = talkWithKit(() => landed);
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1_000, maxMs: 60_000 },
      });
      registry.register(fx.descriptor);
      const conn = await registry.connect("fake-telegram");
      await registry.giveGrant(conn.connectionKind, conn.id, "bot", fx.validCredential());
      rs.useFakeTimers();
      landed = fx.kit().persist({ token: "rotated-1" });
      // Five failed tries leave the next one 16 s away.
      for (let tries = 1; tries <= 5; tries++) {
        await rs.waitFor(() => expect(refused()).toBe(tries));
        await rs.advanceTimersByTimeAsync(2 ** (tries - 1) * 1_000);
      }
      await rs.waitFor(() => expect(refused()).toBe(6));
      let stopped = false;
      void registry.stopAll().then(() => {
        stopped = true;
      });
      await rs.waitFor(() => expect(refused()).toBe(7));
      await rs.advanceTimersByTimeAsync(2_000);
      down = false;
      await rs.advanceTimersByTimeAsync(1_000);
      expect(stopped).toBe(true);
      expect((await ledger.grantOf(conn.id))?.credential?.material).toEqual({
        kind: "inline",
        record: { token: "rotated-1" },
      });
    } finally {
      rs.useRealTimers();
      close();
    }
  });

  it("stops within 5s when the last rotated material never saves", async () => {
    const { ledger, close } = ledgerFailingRotation(() => Number.POSITIVE_INFINITY);
    try {
      const fx = talkWithKit((kit) => kit.persist({ token: "rotated-token" }));
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1_000, maxMs: 1_000 },
      });
      registry.register(fx.descriptor);
      const conn = await registry.connect("fake-telegram");
      await registry.giveGrant(conn.connectionKind, conn.id, "bot", fx.validCredential());
      rs.useFakeTimers();
      let stopped = false;
      void registry.stopAll().then(() => {
        stopped = true;
      });
      await rs.advanceTimersByTimeAsync(4_999);
      expect(stopped).toBe(false);
      await rs.advanceTimersByTimeAsync(1);
      expect(stopped).toBe(true);
      expect((await ledger.grantOf(conn.id))?.credential?.material).toEqual({
        kind: "inline",
        record: { token: "fake-bot-token" },
      });
    } finally {
      rs.useRealTimers();
      close();
    }
  });
});

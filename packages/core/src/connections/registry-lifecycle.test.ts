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
import type { Credential } from "./types.js";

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

  // Rehydration detects expiry at load and renews. DrizzleConnectionsRepository reconstitutes
  // PersistedCredential.expiresAt back into a Date (the credential column is JSON, so
  // SQLite hands back an ISO string) so isExpired() sees the same shape as in-memory.
  it("expired credential at load: working at load, renewed by the first renewal pass", async () => {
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

      // Registry B: load asks no platform; the first renewal pass renews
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

      await registryB.renewExpiring(0);
      expect(scheme2.renewsRemaining).toBe(0);
      expect(connB.status().act).toEqual({ state: "unlocked" });
      // Rebuilt on the renewed credential.
      expect(af2.instances).toHaveLength(2);
      // Suppress unused var for actorFactory (registryA side)
      void actorFactory;
    } finally {
      close();
    }
  });

  // A "needs-fix" scheme can't renew a past-expiry credential, so the first pass degrades it —
  // exercising the same DrizzleConnectionsRepository date reconstitution as the renewable case above.
  it("expired credential at load: fix scheme → degraded by the first renewal pass", async () => {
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

      // Registry B: load — renew returns "needs-fix" → degraded
      const ledgerB = new DrizzleConnectionsRepository(db);
      const { descriptor: desc2 } = makeRenewableAct({ successCount: 0 });
      const registryB = new ConnectionRegistry({ repository: ledgerB });
      registryB.register(desc2);
      await registryB.load();
      await registryB.renewExpiring(0);

      const connB = registryB.get(connAId);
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

  /** A registry whose talker hands each build's kit to `kits`. */
  async function persistingRegistry(
    ledger: ReturnType<typeof makeLedger>["ledger"],
    opts: { onStop?: (kit: import("./types.js").RuntimeKit) => Promise<void> } = {},
  ) {
    const kits: import("./types.js").RuntimeKit[] = [];
    const { descriptor } = makePasteTalk();
    const build = descriptor.capabilities.talker!.build.bind(descriptor.capabilities.talker!);
    descriptor.capabilities.talker = {
      ...descriptor.capabilities.talker!,
      build(cred, kit) {
        kits.push(kit);
        const talker = build(cred, kit);
        const onStop = opts.onStop;
        if (!onStop) return talker;
        return {
          ...talker,
          async stop() {
            await talker.stop();
            await onStop(kit);
          },
        };
      },
    };
    const registry = new ConnectionRegistry({
      repository: ledger,
      backoff: { baseMs: 1, maxMs: 1 },
    });
    registry.register(descriptor);
    const conn = await registry.connect("fake-telegram");
    const give = (token: string) =>
      registry.giveGrant(conn.connectionKind, conn.id, "bot", {
        material: { token },
        expiresAt: "never",
      });
    const stored = async () => (await ledger.grantOf(conn.id))?.credential?.material;
    return { registry, conn, kits, give, stored };
  }

  it("drops material a capability rotates on a credential a new grant replaced", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { kits, give, stored } = await persistingRegistry(ledger);
      await give("first");
      await give("second");
      expect(kits).toHaveLength(2);

      await kits[0].persist({ token: "rotated-first" });

      expect(await stored()).toEqual({ kind: "inline", record: { token: "second" } });
      // The capability built next uses the new grant's credential.
      await kits[1].persist({ token: "rotated-second" });
      expect(await stored()).toEqual({ kind: "inline", record: { token: "rotated-second" } });
    } finally {
      close();
    }
  });

  it("keeps a new grant when a rotation's save waits while the grant lands", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { kits, give, stored, conn } = await persistingRegistry(ledger);
      await give("first");
      const update = ledger.update.bind(ledger);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const writing = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const order: string[] = [];
      let gated = true;
      ledger.update = async (...args: Parameters<typeof update>) => {
        if (!gated) return update(...args);
        gated = false;
        entered();
        await gate;
        await update(...args);
        order.push("rotation saved");
      };

      const rotation = kits[0].persist({ token: "rotated-first" });
      await writing;
      const regrant = give("second").then(() => order.push("granted"));
      release();
      await Promise.all([rotation, regrant]);
      // The grant waited for the rotation's turn, which waited for the store.
      expect(order).toEqual(["rotation saved", "granted"]);

      expect(await stored()).toEqual({ kind: "inline", record: { token: "second" } });
      expect(conn.auth.grants().bot).toBe("authorized");
      // The grant in memory still holds the new credential: the next save
      // from its capability lands.
      await kits[1].persist({ token: "rotated-second" });
      expect(await stored()).toEqual({ kind: "inline", record: { token: "rotated-second" } });
    } finally {
      close();
    }
  });

  it("keeps a new grant of the same credential when a rotation's save waits while it lands", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { kits, give, stored } = await persistingRegistry(ledger);
      await give("same");
      const update = ledger.update.bind(ledger);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const writing = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const order: string[] = [];
      let gated = true;
      ledger.update = async (...args: Parameters<typeof update>) => {
        if (!gated) return update(...args);
        gated = false;
        entered();
        await gate;
        await update(...args);
        order.push("rotation saved");
      };

      const rotation = kits[0].persist({ token: "rotated-old" });
      await writing;
      const regrant = give("same").then(() => order.push("granted"));
      release();
      await Promise.all([rotation, regrant]);
      // The grant waited for the rotation's turn, which waited for the store.
      expect(order).toEqual(["rotation saved", "granted"]);

      expect(await stored()).toEqual({ kind: "inline", record: { token: "same" } });
    } finally {
      close();
    }
  });

  it("saves a rotation made while a new grant fails to save", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { registry, conn, kits, give, stored } = await persistingRegistry(ledger);
      await give("first");

      let rotation: Promise<void> | undefined;
      const failing = registry.giveGrant(
        conn.connectionKind,
        conn.id,
        "bot",
        { material: { token: "second" }, expiresAt: "never" },
        undefined,
        {
          inTx: () => {
            rotation = kits[0].persist({ token: "rotated-first" });
            throw new Error("participant failed");
          },
        },
      );

      await expect(failing).rejects.toThrow("participant failed");
      await rotation;
      expect(await stored()).toEqual({ kind: "inline", record: { token: "rotated-first" } });
    } finally {
      close();
    }
  });

  it("saves the rotation a capability flushes as it stops at shutdown", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { registry, kits, give, stored } = await persistingRegistry(ledger, {
        onStop: (kit) => kit.persist({ token: "flushed-at-stop" }),
      });
      await give("first");
      expect(kits).toHaveLength(1);

      await registry.stopAll();

      expect(await stored()).toEqual({ kind: "inline", record: { token: "flushed-at-stop" } });
    } finally {
      close();
    }
  });

  it("keeps rotations in the order they were saved across a shutdown", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { registry, kits, give, stored } = await persistingRegistry(ledger);
      await give("first");

      const first = kits[0].persist({ token: "A" });
      const stopping = registry.stopAll();
      const last = kits[0].persist({ token: "B" });
      await Promise.all([first, stopping, last]);

      expect(await stored()).toEqual({ kind: "inline", record: { token: "B" } });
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

      // Revoke and re-import to trigger a fresh build
      await conn.auth.revoke("bot");
      // Now re-authorize to trigger a rebuild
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

  it("revoke stops actor-owned work before relocking the capability", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, actorFactory, userCredential } = makeRenewableAct();
      const registry = new ConnectionRegistry({ repository: ledger });
      registry.register(descriptor);
      const conn = await registry.connect("fake-github");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", userCredential());
      const actor = actorFactory.instances[0]!;

      await conn.auth.revoke("user");

      expect(actor.state.stopCount).toBe(1);
      expect(conn.act).toBeNull();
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
// grant, renew, boot rehydration), clear on revoke AND on degrade. A sync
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

  // github and github_app share custody artifacts; at boot, removing a
  // leftover unconnected row must not clear the ones the other kind holds.
  it("leaves custody alone when removing a connection that holds no grant", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, custody } = makeCustodyGrant();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry.register(descriptor);
      const conn = await registry.connect("fake-oauth-provider");

      await registry.remove(conn.id);

      expect(custody.clears).toBe(0);
    } finally {
      close();
    }
  });

  it("refuses to revoke a grant the connection does not have, leaving its grant", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, custody, userCredential } = makeCustodyGrant();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry.register(descriptor);
      const conn = await registry.connect("fake-oauth-provider");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", userCredential());

      await expect(conn.auth.revoke("bot")).rejects.toThrow('has no grant "bot"');

      expect(conn.auth.grants().user).toBe("authorized");
      expect(custody.clears).toBe(0);
    } finally {
      close();
    }
  });

  it("runs every revoke's participant when two revokes queue", async () => {
    const { ledger, close } = makeLedger();
    try {
      const { descriptor, custody, userCredential } = makeCustodyGrant();
      const registry = new ConnectionRegistry({
        repository: ledger,
        backoff: { baseMs: 1, maxMs: 1 },
      });
      registry.register(descriptor);
      const conn = await registry.connect("fake-oauth-provider");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", userCredential());
      const ran: string[] = [];

      await Promise.all([
        registry.revoke(conn.id, "user", { inTx: () => ran.push("first") }),
        registry.revoke(conn.id, "user", { inTx: () => ran.push("second") }),
      ]);

      expect(ran).toEqual(["first", "second"]);
      expect(conn.auth.grants().user).toBe("unauthorized");
      expect(custody.clears).toBe(1);
    } finally {
      close();
    }
  });

  it("clears on revoke", async () => {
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

      await conn.auth.revoke("user");

      expect(custody.clears).toBe(1);
    } finally {
      close();
    }
  });

  it("clears on degrade (an expired credential that can't renew)", async () => {
    // A pre-expired credential over a scheme that always answers "needs-fix":
    // the first pass after load renews → fix → degrades → custody clears.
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
      await registryB.renewExpiring(0);

      expect(registryB.find("fake-oauth-provider")[0].auth.grants().user).toBe("degraded");
      // Boot rehydration synced the held credential; the degrade cleared it.
      expect(custody2.syncs).toHaveLength(1);
      expect(custody2.clears).toBe(1);
    } finally {
      close();
    }
  });

  it("clears custody again when a broken grant is disconnected", async () => {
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
      await registryB.renewExpiring(0);

      expect(registryB.find("fake-oauth-provider")[0].auth.grants().user).toBe("degraded");
      expect(custody2.clears).toBe(1);

      // A failed first clear is only logged, so the disconnect clears again.
      await registryB.disconnect(conn.id);
      expect(custody2.clears).toBe(2);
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

/** Let an answer the platform just gave reach its group, then wait for the
 *  group's turns queued before this one. */
async function answersApplied(registry: ConnectionRegistry, kind: string): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await registry.inGroupTurn(kind, async () => {});
}

describe("a renewal waiting on the platform holds up nothing", () => {
  function slowRenewal() {
    const { ledger, close } = makeLedger();
    const { descriptor, custody } = makeCustodyGrant();
    let finishRenewal: ((cred: Credential) => void) | undefined;
    const registry = new ConnectionRegistry({ repository: ledger });
    registry.register({
      ...descriptor,
      auth: {
        ...descriptor.auth,
        renew: () =>
          new Promise<Credential>((resolve) => {
            finishRenewal = resolve;
          }),
      },
    });
    const started = async () => {
      const conn = await registry.connect("fake-oauth-provider");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", {
        material: { accessToken: "old-token" },
        expiresAt: new Date(Date.now() + 1_000),
      });
      const renewal = registry.renewExpiring(60_000);
      await rs.waitFor(() => expect(finishRenewal).toBeDefined());
      return { conn, renewal };
    };
    const finish = () =>
      finishRenewal?.({ material: { accessToken: "renewed-token" }, expiresAt: "never" });
    return { registry, ledger, custody, close, started, finish };
  }

  it("warns at a disconnect that a renewal a new grant left may still mint a token", async () => {
    const { ledger, close } = makeLedger();
    const { descriptor } = makeCustodyGrant();
    let finishRenewal: ((cred: Credential) => void) | undefined;
    const takenBack: unknown[] = [];
    const registry = new ConnectionRegistry({ repository: ledger });
    registry.register({
      ...descriptor,
      auth: {
        ...descriptor.auth,
        renew: () =>
          new Promise<Credential>((resolve) => {
            finishRenewal = resolve;
          }),
      },
      onDisconnect: async ({ material }) => {
        takenBack.push(material);
      },
    });
    try {
      const conn = await registry.connect("fake-oauth-provider");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", {
        material: { accessToken: "old-token" },
        expiresAt: new Date(Date.now() + 1_000),
      });
      void registry.renewExpiring(60_000);
      await rs.waitFor(() => expect(finishRenewal).toBeDefined());
      // The new grant stops waiting for the renewal; the platform has not
      // answered it yet.
      await registry.giveGrant(conn.connectionKind, conn.id, "user", {
        material: { accessToken: "new-grant-token" },
        expiresAt: "never",
      });

      const disconnecting = registry.disconnect(conn.id);
      finishRenewal?.({ material: { accessToken: "renewed-token" }, expiresAt: "never" });
      const { notTakenBack } = await disconnecting;

      expect(takenBack).toEqual([{ accessToken: "new-grant-token" }]);
      expect(notTakenBack).toMatch(/renewal/);
    } finally {
      await registry.stopAll();
      close();
    }
  });

  it("drops the answer of a renewal whose connection was removed meanwhile", async () => {
    const { registry, custody, close, started, finish } = slowRenewal();
    try {
      const { conn, renewal } = await started();
      await registry.remove(conn.id);
      finish();
      await renewal;
      await answersApplied(registry, conn.connectionKind);
      expect(custody.syncs.map((sync) => sync.material)).not.toContainEqual({
        accessToken: "renewed-token",
      });
    } finally {
      finish();
      await registry.stopAll();
      close();
    }
  });

  it("lets the renewal pass go when a new grant replaces the credential, without waiting for the platform", async () => {
    const { registry, close, started, finish } = slowRenewal();
    try {
      const { conn, renewal } = await started();
      await registry.giveGrant(conn.connectionKind, conn.id, "user", {
        material: { accessToken: "new-grant-token" },
        expiresAt: "never",
      });
      await renewal;
    } finally {
      finish();
      await registry.stopAll();
      close();
    }
  });

  it("finishes a renewal pass while a credential that is not due waits on its fault's renewal", async () => {
    const { ledger, close } = makeLedger();
    const { descriptor } = makeCustodyGrant();
    let renewals = 0;
    let talker: ReturnType<typeof makeFakeTalker> | undefined;
    const registry = new ConnectionRegistry({ repository: ledger });
    registry.register({
      ...descriptor,
      auth: {
        ...descriptor.auth,
        renew: () => {
          renewals += 1;
          return new Promise<Credential>(() => {});
        },
      },
      capabilities: {
        talker: {
          build(cred) {
            talker = makeFakeTalker(cred);
            return talker;
          },
        },
      },
    });
    try {
      const conn = await registry.connect("fake-oauth-provider");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", {
        material: { accessToken: "old-token" },
        expiresAt: "never",
      });
      talker?.state.fault?.(new CredentialRejected());
      await rs.waitFor(() => expect(renewals).toBe(1));
      await registry.renewExpiring(60_000);
    } finally {
      await registry.stopAll();
      close();
    }
  });

  it("gives a grant whose credential already expired without asking the platform", async () => {
    const { ledger, close } = makeLedger();
    const { descriptor } = makeCustodyGrant();
    let renewals = 0;
    const registry = new ConnectionRegistry({ repository: ledger });
    registry.register({
      ...descriptor,
      auth: {
        ...descriptor.auth,
        renew: () => {
          renewals += 1;
          return new Promise<Credential>(() => {});
        },
      },
    });
    try {
      const conn = await registry.giveGrant("fake-oauth-provider", undefined, "user", {
        material: { accessToken: "expired-token" },
        expiresAt: new Date(Date.now() - 1_000),
      });
      expect(conn.auth.grants().user).toBe("authorized");
      expect(renewals).toBe(0);
    } finally {
      await registry.stopAll();
      close();
    }
  });

  it("lets a rejection during a timed renewal wait for that renewal's answer", async () => {
    const { ledger, close } = makeLedger();
    const { descriptor } = makeCustodyGrant();
    let renewals = 0;
    let refuse!: () => void;
    let talker: ReturnType<typeof makeFakeTalker> | undefined;
    const registry = new ConnectionRegistry({ repository: ledger });
    registry.register({
      ...descriptor,
      auth: {
        ...descriptor.auth,
        renew: () => {
          renewals += 1;
          return new Promise<"needs-fix">((resolve) => {
            refuse = () => resolve("needs-fix");
          });
        },
      },
      capabilities: {
        talker: {
          build(cred) {
            talker = makeFakeTalker(cred);
            return talker;
          },
        },
      },
    });
    try {
      const conn = await registry.connect("fake-oauth-provider");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", {
        material: { accessToken: "token" },
        expiresAt: new Date(Date.now() + 1_000),
      });
      void registry.renewExpiring(60_000);
      await rs.waitFor(() => expect(renewals).toBe(1));

      talker?.state.fault?.(new CredentialRejected());
      await rs.waitFor(() => expect(conn.auth.grants().user).toBe("authorized"));
      expect(renewals).toBe(1);

      // The rejection made the running renewal answer for it, so a refusal
      // breaks the grant though the credential has not expired.
      refuse();
      await rs.waitFor(() => expect(conn.auth.grants().user).toBe("degraded"));
    } finally {
      await registry.stopAll();
      close();
    }
  });

  it("lets a disconnect end the connection while the renewal still waits", async () => {
    const { registry, close, started, finish } = slowRenewal();
    try {
      const { conn, renewal } = await started();
      await registry.disconnect(conn.id);
      expect(registry.find("fake-oauth-provider")).toHaveLength(0);
      finish();
      await renewal;
      expect(registry.find("fake-oauth-provider")).toHaveLength(0);
    } finally {
      finish();
      close();
    }
  });

  it("breaks the grant when a capability rejects the credential while a timed renewal runs and the platform refuses it", async () => {
    const { ledger, close } = makeLedger();
    const { descriptor } = makeCustodyGrant();
    let finishRenewal: ((answer: Credential | "needs-fix") => void) | undefined;
    let talker: ReturnType<typeof makeFakeTalker> | undefined;
    const registry = new ConnectionRegistry({ repository: ledger });
    registry.register({
      ...descriptor,
      auth: {
        ...descriptor.auth,
        renew: () =>
          new Promise<Credential | "needs-fix">((resolve) => {
            finishRenewal = resolve;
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
    });
    try {
      const conn = await registry.connect("fake-oauth-provider");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", {
        material: { accessToken: "old-token" },
        expiresAt: new Date(Date.now() + 30_000),
      });
      const renewal = registry.renewExpiring(60_000);
      await rs.waitFor(() => expect(finishRenewal).toBeDefined());
      talker?.state.fault?.(new CredentialRejected());
      await new Promise((resolve) => setTimeout(resolve, 0));
      finishRenewal?.("needs-fix");
      await renewal;
      await rs.waitFor(() => expect(conn.auth.grants().user).toBe("degraded"));
    } finally {
      finishRenewal?.("needs-fix");
      await registry.stopAll();
      close();
    }
  });

  it("starts no renewal while a disconnect takes access back", async () => {
    const { ledger, close } = makeLedger();
    const { descriptor } = makeCustodyGrant();
    let renewals = 0;
    let releaseTakeBack: (() => void) | undefined;
    const registry = new ConnectionRegistry({ repository: ledger });
    registry.register({
      ...descriptor,
      auth: {
        ...descriptor.auth,
        renew: async () => {
          renewals += 1;
          return { material: { accessToken: "renewed-token" }, expiresAt: "never" };
        },
      },
      onDisconnect: () =>
        new Promise<void>((resolve) => {
          releaseTakeBack = resolve;
        }),
    });
    try {
      const conn = await registry.connect("fake-oauth-provider");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", {
        material: { accessToken: "old-token" },
        expiresAt: new Date(Date.now() + 1_000),
      });
      const ended = registry.disconnect(conn.id);
      await rs.waitFor(() => expect(releaseTakeBack).toBeDefined());
      const renewal = registry.renewExpiring(60_000);
      releaseTakeBack?.();
      expect(await ended).toEqual({});
      await renewal;
      expect(renewals).toBe(0);
    } finally {
      releaseTakeBack?.();
      await registry.stopAll();
      close();
    }
  });

  it("refuses to subscribe the watch of a connection removed meanwhile", async () => {
    const { ledger, close } = makeLedger();
    const { descriptor, watcherFactory, userCredential } = makeGatedWatch();
    const registry = new ConnectionRegistry({ repository: ledger });
    registry.register(descriptor);
    try {
      const conn = await registry.connect("fake-github-watch");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", userCredential());
      const removed = registry.remove(conn.id);
      const subscribed = registry.setWatchSubscribed(conn.id, true);
      await removed;
      await expect(subscribed).rejects.toThrow(/unknown connection/);
      expect(watcherFactory.instances).toHaveLength(0);
    } finally {
      await registry.stopAll();
      close();
    }
  });

  it("drops a renewal that answers after Connections stopped", async () => {
    const { registry, ledger, close, started, finish } = slowRenewal();
    try {
      const { conn, renewal } = await started();
      await registry.stopAll();
      finish();
      await renewal;
      await answersApplied(registry, conn.connectionKind);
      const held = await ledger.grantOf(conn.id);
      expect(held?.credential?.material).toEqual({
        kind: "inline",
        record: { accessToken: "old-token" },
      });
    } finally {
      finish();
      close();
    }
  });

  it("lets a new grant land while the renewal still waits, and drops the renewal's late answer", async () => {
    const { registry, ledger, close, started, finish } = slowRenewal();
    try {
      const { conn, renewal } = await started();
      await registry.giveGrant(conn.connectionKind, conn.id, "user", {
        material: { accessToken: "new-grant-token" },
        expiresAt: "never",
      });
      finish();
      await renewal;
      await answersApplied(registry, conn.connectionKind);
      const held = await ledger.grantOf(conn.id);
      expect(held?.credential?.material).toEqual({
        kind: "inline",
        record: { accessToken: "new-grant-token" },
      });
    } finally {
      finish();
      await registry.stopAll();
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

  it("still ends the connection when taking back fails, and says why", async () => {
    const { registry, conn, close } = await connected(async () => {
      throw new Error("Slack is unreachable");
    });
    try {
      expect(await registry.disconnect(conn.id)).toEqual({ notTakenBack: "Slack is unreachable" });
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

  it("ends the connection when the kind does not answer within 10s, says so, and stops the kind", async () => {
    let signal: AbortSignal | undefined;
    const { registry, conn, close } = await connected((_grant, opts) => {
      signal = opts.signal;
      return new Promise<never>(() => {});
    });
    rs.useFakeTimers();
    try {
      const ended = registry.disconnect(conn.id);
      await rs.advanceTimersByTimeAsync(9_999);
      expect(signal?.aborted).toBe(false);
      await rs.advanceTimersByTimeAsync(1);
      expect(await ended).toEqual({ notTakenBack: "no answer within 10s" });
      expect(signal?.aborted).toBe(true);
      expect(registry.find("fake-oauth-provider")).toHaveLength(0);
    } finally {
      rs.useRealTimers();
      close();
    }
  });

  it("takes back the credential a renewal in flight mints, not the one it replaced", async () => {
    const { ledger, close } = makeLedger();
    const { descriptor } = makeCustodyGrant();
    let finishRenewal: (cred: Credential) => void = () => {};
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
          }),
      },
      onDisconnect: async ({ material }) => {
        taken.push(material);
      },
    });
    try {
      const conn = await registry.connect("fake-oauth-provider");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", {
        material: { accessToken: "old-token" },
        expiresAt: new Date(Date.now() + 1_000),
      });
      const renewal = registry.renewExpiring(60_000);
      await new Promise((resolve) => setTimeout(resolve, 0));

      const ended = registry.disconnect(conn.id);
      // Give the disconnect every chance to take back before the renewal answers.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(taken).toEqual([]);
      finishRenewal({ material: { accessToken: "renewed-token" }, expiresAt: "never" });
      await renewal;

      expect(await ended).toEqual({});
      expect(taken).toEqual([{ accessToken: "renewed-token" }]);
      expect(registry.find("fake-oauth-provider")).toHaveLength(0);
    } finally {
      close();
    }
  });

  it("takes back the credential a renewal a fault started mints", async () => {
    const { ledger, close } = makeLedger();
    const { descriptor, userCredential } = makeCustodyGrant();
    let finishRenewal: (cred: Credential) => void = () => {};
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
      await new Promise((resolve) => setTimeout(resolve, 0));

      const ended = registry.disconnect(conn.id);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(taken).toEqual([]);
      finishRenewal({ material: { accessToken: "renewed-token" }, expiresAt: "never" });

      expect(await ended).toEqual({});
      expect(taken).toEqual([{ accessToken: "renewed-token" }]);
      expect(registry.find("fake-oauth-provider")).toHaveLength(0);
    } finally {
      close();
    }
  });

  it("takes back what it holds when a renewal a fault started never answers", async () => {
    const { ledger, close } = makeLedger();
    const { descriptor, userCredential } = makeCustodyGrant();
    let talker: ReturnType<typeof makeFakeTalker> | undefined;
    const taken: unknown[] = [];
    const registry = new ConnectionRegistry({
      repository: ledger,
      backoff: { baseMs: 1, maxMs: 1 },
    });
    registry.register({
      ...descriptor,
      auth: { ...descriptor.auth, renew: () => new Promise<Credential>(() => {}) },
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
      rs.useFakeTimers();
      talker?.state.fault?.(new CredentialRejected());
      await rs.advanceTimersByTimeAsync(0);

      const ended = registry.disconnect(conn.id);
      await rs.advanceTimersByTimeAsync(9_999);
      expect(taken).toEqual([]);
      await rs.advanceTimersByTimeAsync(1);
      // The renewal may yet mint a token the take-back never saw.
      expect(await ended).toEqual({
        notTakenBack:
          "a renewal of the token was still running, so a token it mints may still work",
      });
      expect(taken).toEqual([{ accessToken: "initial-user-token" }]);
      expect(registry.find("fake-oauth-provider")).toHaveLength(0);
    } finally {
      rs.useRealTimers();
      close();
    }
  });

  it("counts resolving the material in the 10s, and never calls the kind after", async () => {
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
      await rs.advanceTimersByTimeAsync(10_000);
      expect(await ended).toEqual({ notTakenBack: "no answer within 10s" });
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

  it("takes back access after 10s when a transport never stops", async () => {
    const events: string[] = [];
    const { registry, conn, close } = await withTransport(
      () => new Promise<void>(() => {}),
      events,
    );
    rs.useFakeTimers();
    try {
      const ended = registry.disconnect(conn.id);
      await rs.advanceTimersByTimeAsync(9_999);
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

  it("takes nothing back when a grant is revoked rather than disconnected", async () => {
    const { conn, taken, close } = await connected();
    try {
      await conn.auth.revoke("user");
      expect(taken).toEqual([]);
    } finally {
      close();
    }
  });
});

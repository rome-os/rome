// Registry discovery contract tests.
//
// Covers spec scenarios: 1 (chat unlocked by its grant), 2 (needs-auth precision),
// 3 (import unlocks + onUnlocked), 4 (every grant is a fresh grant),
// 14 (removing a connection), 16 (late onUnlocked registration),
// 17 (register validation), 18 (load with unregistered service).
//
// The suite runs against the drizzle-backed ledger (fresh test db per test).

import { NO_GRANT } from "./grant.js";
import { describe, it, expect } from "@rstest/core";
import { ConnectionRegistry } from "./registry.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import { createTestDb } from "../test/db.js";
import {
  makePasteTalk,
  makeBotAll,
  makeRenewableAct,
  makeInboundMessage,
} from "./test-fixtures.js";
import type { ConnectionsRepository } from "./repository.js";
import type { Connection } from "./types.js";
import { hearAll } from "../test/fake-connections.js";

// Ledger factory — a fresh drizzle-backed ledger per test

function makeLedger(): ConnectionsRepository {
  return new DrizzleConnectionsRepository(createTestDb().db);
}

// Helpers

function makeRegistry(ledger: ConnectionsRepository): ConnectionRegistry {
  return new ConnectionRegistry({ repository: ledger });
}

// Scenario 1 — chat unlocked by its grant; onUnlocked fires; talker roundtrip

describe("scenario 1: chat unlocked by its grant", () => {
  it("talk is locked at connect and unlocked once the grant is held", async () => {
    const ledger = makeLedger();
    const reg = makeRegistry(ledger);
    const { descriptor, messaging, talkerFactory, validCredential } = makePasteTalk();
    reg.register(descriptor, { messaging });

    const conn = await reg.connect("fake-telegram");
    expect(conn.isUnlocked("chat")).toBe(false);
    await reg.giveGrant(conn.connectionKind, conn.id, { credential: validCredential() });

    expect(conn.isUnlocked("chat")).toBe(true);
    expect(conn.act).toBeNull();
    expect(talkerFactory.instances).toHaveLength(1);
  });

  it("status reports unlocked for talk, unsupported for act", async () => {
    const ledger = makeLedger();
    const reg = makeRegistry(ledger);
    const { descriptor, messaging, validCredential } = makePasteTalk();
    reg.register(descriptor, { messaging });

    const conn = await reg.connect("fake-telegram");
    await reg.giveGrant(conn.connectionKind, conn.id, { credential: validCredential() });
    const s = conn.status();

    expect(s.chat).toEqual({ state: "unlocked" });
    expect(s.act).toEqual({ state: "unsupported" });
  });

  it("onUnlocked fires when registered before connect", async () => {
    const ledger = makeLedger();
    const reg = makeRegistry(ledger);
    const { descriptor, messaging, validCredential } = makePasteTalk();
    reg.register(descriptor, { messaging });

    const fired: Connection[] = [];
    reg.onUnlocked("chat", (c) => fired.push(c));

    const conn = await reg.connect("fake-telegram");
    await reg.giveGrant(conn.connectionKind, conn.id, { credential: validCredential() });

    expect(fired).toHaveLength(1);
    expect(fired[0].id).toBe(conn.id);
  });

  it("deliver→handler roundtrip: message delivered via onMessage reaches the handler", async () => {
    const ledger = makeLedger();
    const reg = makeRegistry(ledger);
    const { descriptor, messaging, talkerFactory, validCredential } = makePasteTalk();
    reg.register(descriptor, { messaging });

    const conn = await reg.connect("fake-telegram");
    await reg.giveGrant(conn.connectionKind, conn.id, { credential: validCredential() });
    const received: unknown[] = [];
    hearAll(reg, async (msg) => {
      received.push(msg);
    });

    const msg = makeInboundMessage({ content: { text: "hello", attachments: [] } });
    talkerFactory.instances[0].state.deliver!(msg);

    expect(received).toHaveLength(1);
    expect(received[0]).toBe(msg);
  });
});

// Scenario 2 — needs-auth precision: botAll with nothing granted

describe("scenario 2: needs-auth precision", () => {
  it("talk status reports needs-auth with [bot] before any grant", async () => {
    const ledger = makeLedger();
    const reg = makeRegistry(ledger);
    const { descriptor, messaging } = makeBotAll();
    reg.register(descriptor, { messaging });

    const conn = await reg.connect("fake-discord");
    const s = conn.status();

    expect(s.chat).toEqual({ state: "needs-auth" });
  });

  it("act status reports needs-auth with [bot] before any grant", async () => {
    const ledger = makeLedger();
    const reg = makeRegistry(ledger);
    const { descriptor, messaging } = makeBotAll();
    reg.register(descriptor, { messaging });

    const conn = await reg.connect("fake-discord");
    const s = conn.status();

    expect(s.act).toEqual({ state: "needs-auth" });
  });

  it("after bot import: talk and act are unlocked", async () => {
    const ledger = makeLedger();
    const reg = makeRegistry(ledger);
    const { descriptor, messaging, botCredential } = makeBotAll();
    reg.register(descriptor, { messaging });

    const conn = await reg.connect("fake-discord");
    await reg.giveGrant(conn.connectionKind, conn.id, { credential: botCredential() });

    const s = conn.status();

    expect(s.chat).toEqual({ state: "unlocked" });
    expect(s.act).toEqual({ state: "unlocked" });
  });

  it("talk and act handles are non-null after bot import", async () => {
    const ledger = makeLedger();
    const reg = makeRegistry(ledger);
    const { descriptor, messaging, botCredential } = makeBotAll();
    reg.register(descriptor, { messaging });

    const conn = await reg.connect("fake-discord");
    await reg.giveGrant(conn.connectionKind, conn.id, { credential: botCredential() });

    expect(conn.isUnlocked("chat")).toBe(true);
    expect(conn.act).not.toBeNull();
  });
});

// Scenario 3 — authorize via grant unlocks + fires onUnlocked once per cap

describe("scenario 3: import unlocks + fires onUnlocked", () => {
  it("grant transitions grants() to authorized", async () => {
    const ledger = makeLedger();
    const reg = makeRegistry(ledger);
    const { descriptor, messaging, botCredential } = makeBotAll();
    reg.register(descriptor, { messaging });

    const conn = await reg.connect("fake-discord");
    expect(conn.grantState()).toBe("unauthorized");

    await reg.giveGrant(conn.connectionKind, conn.id, { credential: botCredential() });

    expect(conn.grantState()).toBe("authorized");
  });

  it("onUnlocked fires for talk and act after bot import", async () => {
    const ledger = makeLedger();
    const reg = makeRegistry(ledger);
    const { descriptor, messaging, botCredential } = makeBotAll();
    reg.register(descriptor, { messaging });

    const talkFired: Connection[] = [];
    const actFired: Connection[] = [];
    reg.onUnlocked("chat", (c) => talkFired.push(c));
    reg.onUnlocked("act", (c) => actFired.push(c));

    const conn = await reg.connect("fake-discord");
    await reg.giveGrant(conn.connectionKind, conn.id, { credential: botCredential() });

    expect(talkFired).toHaveLength(1);
    expect(talkFired[0].id).toBe(conn.id);
    expect(actFired).toHaveLength(1);
    expect(actFired[0].id).toBe(conn.id);
  });

  it("onUnlocked fires ONCE per cap (not twice) for a single import", async () => {
    const ledger = makeLedger();
    const reg = makeRegistry(ledger);
    const { descriptor, messaging, botCredential } = makeBotAll();
    reg.register(descriptor, { messaging });

    let count = 0;
    reg.onUnlocked("chat", () => count++);

    const conn = await reg.connect("fake-discord");
    await reg.giveGrant(conn.connectionKind, conn.id, { credential: botCredential() });

    expect(count).toBe(1);
  });
});

// Scenario 4 — every grant is a fresh grant: even the same material rebuilds

describe("scenario 4: every grant is a fresh grant", () => {
  it("a grant rebuilds the epoch", async () => {
    const ledger = makeLedger();
    const reg = makeRegistry(ledger);
    const { descriptor, messaging, botCredential, talkerFactory } = makeBotAll();
    reg.register(descriptor, { messaging });

    const conn = await reg.connect("fake-discord");
    await reg.giveGrant(conn.connectionKind, conn.id, { credential: botCredential() });

    const firstInstance = talkerFactory.instances[0];

    // Import a credential with different material.
    await reg.giveGrant(conn.connectionKind, conn.id, {
      credential: {
        material: { token: "different-token" },
        expiresAt: "never",
      },
    });

    // Old instance stopped, new one built.
    expect(firstInstance.state.stopCount).toBe(1);
    expect(talkerFactory.instances).toHaveLength(2);
  });

  it("fixing the same material activates a capability whose build failed", async () => {
    const reg = makeRegistry(makeLedger());
    const fx = makePasteTalk();
    const talker = fx.messaging;
    let failNext = true;
    reg.register(
      {
        ...fx.descriptor,
      },
      {
        messaging: {
          ...talker,
          createClient(...args: Parameters<typeof talker.createClient>) {
            if (failNext) {
              failNext = false;
              throw new Error("build failed");
            }
            return talker.createClient(...args);
          },
        },
      },
    );
    const conn = await reg.connect("fake-telegram");

    await reg.giveGrant(conn.connectionKind, conn.id, { credential: fx.validCredential() });
    expect(conn.isUnlocked("chat")).toBe(false);
    await reg.giveGrant(conn.connectionKind, conn.id, { credential: fx.validCredential() });

    expect(conn.isUnlocked("chat")).toBe(true);
  });

  it("fixing same material with a later expiry keeps the grant from renewing early", async () => {
    const now = new Date("2026-10-26T00:00:00Z");
    const reg = new ConnectionRegistry({ repository: makeLedger(), clock: () => now });
    const { descriptor, userScheme } = makeRenewableAct();
    reg.register(descriptor);
    const conn = await reg.connect("fake-github");
    const material = { token: "same-token" };

    await reg.giveGrant(conn.connectionKind, conn.id, {
      credential: {
        material,
        expiresAt: new Date(now.getTime() + 60_000),
      },
    });
    await reg.giveGrant(conn.connectionKind, conn.id, {
      credential: {
        material: { ...material },
        expiresAt: new Date(now.getTime() + 10 * 24 * 60 * 60_000),
      },
    });
    await reg.renewExpiring(60 * 60_000);

    // The live credential took the later expiry, so nothing was due to renew.
    expect(userScheme.materialHistory).toEqual([]);
  });
});

// Removing a connection leaves no access behind

describe("removing a connection", () => {
  it("keeps no grant of a removed connection", async () => {
    const ledger = makeLedger();
    const reg = makeRegistry(ledger);
    const { descriptor, messaging } = makeBotAll();
    reg.register(descriptor, { messaging });

    const conn = await reg.connect("fake-discord");

    // Verify grant rows exist first.
    expect(await ledger.grantOf(conn.id)).not.toBeNull();

    await reg.remove(conn.id);

    // Grant row must be gone after deletion.
    const afterBot = await ledger.grantOf(conn.id);
    expect(afterBot).toBeNull();
  });
});

// Scenario 16 — late onUnlocked registration

describe("scenario 16: late onUnlocked registration", () => {
  it("onUnlocked fires immediately for already-unlocked connections when registered late", async () => {
    const ledger = makeLedger();
    const reg = makeRegistry(ledger);
    const { descriptor, messaging, validCredential } = makePasteTalk();
    reg.register(descriptor, { messaging });

    // Connect and give access first, so talk is unlocked.
    const conn = await reg.connect("fake-telegram");
    await reg.giveGrant(conn.connectionKind, conn.id, { credential: validCredential() });

    // Register the handler AFTER the connection is already unlocked.
    const fired: Connection[] = [];
    reg.onUnlocked("chat", (c) => fired.push(c));

    // Handler must fire immediately for the already-unlocked connection.
    expect(fired).toHaveLength(1);
    expect(fired[0].id).toBe(conn.id);
  });

  it("onUnlocked fires immediately for multiple already-unlocked connections", async () => {
    const ledger = makeLedger();
    const reg = makeRegistry(ledger);
    const { descriptor, messaging, validCredential } = makePasteTalk();
    reg.register(descriptor, { messaging });
    reg.register({ ...descriptor, id: "fake-signal" }, { messaging });

    const connA = await reg.connect("fake-telegram");
    const connB = await reg.connect("fake-signal");
    await reg.giveGrant(connA.connectionKind, connA.id, { credential: validCredential() });
    await reg.giveGrant(connB.connectionKind, connB.id, { credential: validCredential() });

    const fired: Connection[] = [];
    reg.onUnlocked("chat", (c) => fired.push(c));

    expect(fired).toHaveLength(2);
    const ids = fired.map((c) => c.id);
    expect(ids).toContain(connA.id);
    expect(ids).toContain(connB.id);
  });

  it("onUnlocked fires only for unlocked (not locked) connections when registered late", async () => {
    const ledger = makeLedger();
    const reg = makeRegistry(ledger);
    const { descriptor, messaging } = makePasteTalk();
    reg.register(descriptor, { messaging });

    // Connect without importing a credential → locked.
    await reg.connect("fake-telegram");

    const fired: Connection[] = [];
    reg.onUnlocked("chat", (c) => fired.push(c));

    // No fire because the connection is locked (needs-auth).
    expect(fired).toHaveLength(0);
  });
});

// Scenario 17 — register() validation

describe("scenario 17: register() validation", () => {
  it("throws on duplicate service name", async () => {
    const ledger = makeLedger();
    const reg = makeRegistry(ledger);
    const { descriptor, messaging } = makePasteTalk();
    reg.register(descriptor, { messaging });

    expect(() => reg.register(descriptor, { messaging })).toThrow(/duplicate/i);
  });
});

// Scenario 18 — load() with rows for an unregistered service

describe("scenario 18: load() with unregistered service rows", () => {
  it("load() still loads known-service connections when unknown ones exist alongside them", async () => {
    const ledger = makeLedger();

    // Insert an orphan.
    ledger.transaction((tx) =>
      ledger.save(tx, {
        id: "orphan-conn-2",
        connectionKind: "ghost-service-2",
        label: "ghost2",
        createdAt: new Date(),
        grant: NO_GRANT,
      }),
    );

    const reg = makeRegistry(ledger);
    const { descriptor, messaging, validCredential } = makePasteTalk();
    reg.register(descriptor, { messaging });

    // Also mint a real connection through the registry (goes through ledger).
    const conn = await reg.connect("fake-telegram");
    await reg.giveGrant(conn.connectionKind, conn.id, { credential: validCredential() });
    expect(conn.isUnlocked("chat")).toBe(true);

    // Create a new registry over the same ledger and load.
    const reg2 = makeRegistry(ledger);
    reg2.register({ ...descriptor }, { messaging });

    await reg2.load();

    const loaded = reg2.find("fake-telegram");
    expect(loaded).toHaveLength(1);
    expect(loaded[0].id).toBe(conn.id);
    expect(loaded[0].isUnlocked("chat")).toBe(true);
  });

  it("all() does not include orphaned unknown-service connections after load", async () => {
    const ledger = makeLedger();

    ledger.transaction((tx) =>
      ledger.save(tx, {
        id: "orphan-conn-3",
        connectionKind: "totally-unknown",
        label: "unknown",
        createdAt: new Date(),
        grant: NO_GRANT,
      }),
    );

    const reg = makeRegistry(ledger);
    await reg.load();

    const all = reg.all();
    const orphan = all.find((c) => c.id === "orphan-conn-3");
    expect(orphan).toBeUndefined();
  });
});

describe("startup capability activation barrier", () => {
  it("hydrates connections without starting Talk until the cutover releases the barrier", async () => {
    const ledger = makeLedger();
    const first = makePasteTalk();
    const before = makeRegistry(ledger);
    before.register(first.descriptor, first);
    const { id } = await before.connect("fake-telegram", "Telegram");
    await before.giveGrant("fake-telegram", id, { credential: first.validCredential() });

    const reg = makeRegistry(ledger);
    const { descriptor, messaging, talkerFactory } = makePasteTalk();
    reg.register(descriptor, { messaging });
    const unlocked: Connection[] = [];
    reg.onUnlocked("chat", (connection) => unlocked.push(connection));

    await reg.load({ deferCapabilities: true });

    expect(reg.get(id).isUnlocked("chat")).toBe(false);
    expect(talkerFactory.instances).toHaveLength(0);
    expect(unlocked).toHaveLength(0);

    reg.startCapabilities();

    expect(reg.get(id).isUnlocked("chat")).toBe(true);
    expect(talkerFactory.instances).toHaveLength(1);
    expect(unlocked).toEqual([reg.get(id)]);
  });
});

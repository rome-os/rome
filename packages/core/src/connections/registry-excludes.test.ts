// Seam under test: ConnectionRegistry.giveGrant refusing a grant to a kind
// while a kind it excludes is connected. Both GitHub connections write one
// token file, so only one of them may hold a grant. Observed through the ledger.

import { describe, expect, it } from "@rstest/core";
import { createTestDb } from "../test/db.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import { ConnectionRegistry } from "./registry.js";
import { makePasteTalk } from "./test-fixtures.js";
import type { ConnectionDescriptor, Credential } from "./types.js";

const A = "fake-github";
const B = "fake-github-app";

const order: string[] = [];
let releaseClear: () => void = () => {};

function excluding(kind: string, other: string): ConnectionDescriptor {
  const { descriptor } = makePasteTalk();
  return {
    ...descriptor,
    connectionKind: kind,
    label: kind,
    excludes: [other],
    // What the two share: written on a grant, cleared on a disconnect.
    custody: {
      async sync() {
        order.push(`sync ${kind}`);
      },
      async clear() {
        await new Promise<void>((resolve) => {
          releaseClear = resolve;
        });
        order.push(`clear ${kind}`);
      },
    },
  };
}

const credential: Credential = { material: { token: "t" }, expiresAt: "never" };

function setupRegistry() {
  const db = createTestDb();
  const ledger = new DrizzleConnectionsRepository(db.db);
  const registry = new ConnectionRegistry({ repository: ledger });
  registry.register(excluding(A, B));
  registry.register(excluding(B, A));
  const grantOf = (kind: string) => registry.giveGrant(kind, undefined, "bot", credential);
  const granted = (kind: string) => registry.find(kind).some((c) => c.state() !== null);
  return { ...db, registry, grantOf, granted };
}

describe("ConnectionRegistry.giveGrant excludes", () => {
  it("refuses a grant while the excluded kind is connected, and writes nothing", async () => {
    const { grantOf, granted, close } = setupRegistry();
    try {
      await grantOf(A);
      await expect(grantOf(B)).rejects.toThrow(/Disconnect it/);
      expect(granted(B)).toBe(false);
    } finally {
      close();
    }
  });

  it("grants nothing on a sign-in while the excluded kind is connected", async () => {
    const { registry, granted, grantOf, close } = setupRegistry();
    try {
      await grantOf(A);
      await registry.giveGrant(B, undefined, "bot", credential, undefined, { signIn: true });
      expect(granted(B)).toBe(false);
    } finally {
      close();
    }
  });

  it("lands a grant only after the other kind's disconnect has cleared what they share", async () => {
    const { registry, grantOf, granted, close } = setupRegistry();
    try {
      await grantOf(A);
      order.length = 0;
      const disconnecting = registry.disconnect(registry.find(A)[0].id);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const granting = grantOf(B);
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(granted(B)).toBe(false);
      releaseClear();
      await disconnecting;
      await granting;
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(order).toEqual([`clear ${A}`, `sync ${B}`]);
      expect(granted(B)).toBe(true);
    } finally {
      close();
    }
  });

  it("lets only one of two grants started at once land", async () => {
    const { grantOf, granted, close } = setupRegistry();
    try {
      const results = await Promise.allSettled([grantOf(A), grantOf(B)]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(Number(granted(A)) + Number(granted(B))).toBe(1);
    } finally {
      close();
    }
  });
});

describe("ConnectionRegistry.giveGrant on a deprecated kind", () => {
  function setupDeprecated() {
    const db = createTestDb();
    const ledger = new DrizzleConnectionsRepository(db.db);
    const registry = new ConnectionRegistry({ repository: ledger });
    const { descriptor } = makePasteTalk();
    registry.register({ ...descriptor, connectionKind: "old", label: "Old", deprecated: true });
    return { ...db, registry };
  }

  it("refuses a grant that would start a new connection, and writes nothing", async () => {
    const { registry, close } = setupDeprecated();
    try {
      await expect(registry.giveGrant("old", undefined, "bot", credential)).rejects.toThrow(
        /Old is deprecated/,
      );
      expect(registry.find("old")).toHaveLength(0);
    } finally {
      close();
    }
  });

  it("still grants to a connection already made", async () => {
    const { registry, close } = setupDeprecated();
    try {
      const existing = await registry.connect("old");
      await registry.giveGrant("old", existing.id, "bot", credential);
      expect(registry.find("old").map((c) => c.state() !== null)).toEqual([true]);
    } finally {
      close();
    }
  });
});

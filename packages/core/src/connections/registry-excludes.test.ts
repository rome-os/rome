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

function excluding(kind: string, other: string): ConnectionDescriptor {
  const { descriptor } = makePasteTalk();
  return { ...descriptor, connectionKind: kind, label: kind, excludes: [other] };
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

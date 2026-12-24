// Seam under test: ConnectionRegistry.giveGrant for a service that two kinds connect, as
// both GitHub connections do. They share one token file. Observed through the ledger.

import { describe, expect, it } from "@rstest/core";
import { createTestDb } from "../test/db.js";
import { AccountAlreadyConnectedError } from "./errors.js";
import { oauthDescriptor } from "./oauth/test-descriptor.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import { ConnectionRegistry } from "./registry.js";
import { makePasteTalk } from "./test-fixtures.js";
import type { Credential, GrantCustody } from "./types.js";

const credential: Credential = { material: { accessToken: "t" }, expiresAt: "never" };

type Github = "github" | "github_app";

function setupRegistry() {
  const order: string[] = [];
  let releaseClear: () => void = () => {};
  const custody: GrantCustody = {
    async sync() {
      order.push("sync");
    },
    async clear() {
      await new Promise<void>((resolve) => {
        releaseClear = resolve;
      });
      order.push("clear");
    },
  };
  const db = createTestDb();
  const registry = new ConnectionRegistry({ repository: new DrizzleConnectionsRepository(db.db) });
  for (const kind of ["github", "github_app"] as const)
    registry.register({ ...oauthDescriptor(kind), custody });
  return {
    ...db,
    registry,
    order,
    releaseClear: () => releaseClear(),
    grantOf: (kind: Github, subject: string, opts: { signIn?: boolean } = {}) =>
      registry.giveGrant(kind, undefined, "user", credential, { subject, login: subject }, opts),
    granted: (kind: Github) =>
      registry.find(kind).filter((connection) => connection.state() !== null).length,
  };
}

describe("ConnectionRegistry.giveGrant for a service that two kinds connect", () => {
  it("connects another account by the other kind", async () => {
    const { grantOf, granted, close } = setupRegistry();
    try {
      await grantOf("github", "1");
      await grantOf("github_app", "2");
      await grantOf("github_app", "3");
      expect([granted("github"), granted("github_app")]).toEqual([1, 2]);
    } finally {
      close();
    }
  });

  it("refuses an account that the other kind holds, and writes nothing", async () => {
    const { grantOf, granted, close } = setupRegistry();
    try {
      await grantOf("github", "1");
      await expect(grantOf("github_app", "1")).rejects.toThrow(AccountAlreadyConnectedError);
      expect(granted("github_app")).toBe(0);
    } finally {
      close();
    }
  });

  it("grants nothing on a sign-in to Rome while the other kind is connected", async () => {
    const { grantOf, granted, close } = setupRegistry();
    try {
      await grantOf("github", "1");
      await grantOf("github_app", "2", { signIn: true });
      expect(granted("github_app")).toBe(0);
    } finally {
      close();
    }
  });

  it("writes a grant's copies only after the other kind's disconnect has cleared what they share", async () => {
    const { registry, order, releaseClear, grantOf, granted, close } = setupRegistry();
    try {
      await grantOf("github", "1");
      order.length = 0;
      const disconnecting = registry.disconnect(registry.find("github")[0].id);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const granting = grantOf("github_app", "1");
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(order).toEqual([]);
      releaseClear();
      await disconnecting;
      await granting;
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(order.lastIndexOf("clear")).toBe(0);
      expect(order.at(-1)).toBe("sync");
      expect(granted("github_app")).toBe(1);
    } finally {
      close();
    }
  });

  it("lets only one of two grants of one account started at once land", async () => {
    const { grantOf, granted, close } = setupRegistry();
    try {
      const results = await Promise.allSettled([
        grantOf("github", "1"),
        grantOf("github_app", "1"),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(granted("github") + granted("github_app")).toBe(1);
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

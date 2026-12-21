// Seam under test: the copies of a credential (a kind's custody) follow what
// the store committed, never what the registry only meant to save.

import { describe, expect, it } from "@rstest/core";
import { createLogger } from "../logger.js";
import { createTestDb } from "../test/db.js";
import { ConnectionStore } from "./connection-store.js";
import { ConnectionRegistry } from "./registry.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import { makeCustodyRecorder, makePasteTalk } from "./test-fixtures.js";
import type { Credential } from "./types.js";

const credential: Credential = { material: { token: "t" }, expiresAt: "never" };

describe("ConnectionStore", () => {
  it("writes no copies when the save that would give them rolls back", async () => {
    const db = createTestDb();
    try {
      const custody = makeCustodyRecorder();
      const store = new ConnectionStore(
        new DrizzleConnectionsRepository(db.db),
        () => custody,
        createLogger("test"),
      );
      const connection = {
        id: "c1",
        connectionKind: "fake-telegram",
        label: "fake-telegram",
        createdAt: new Date(),
        grant: {
          state: "authorized" as const,
          credential: {
            material: { kind: "inline" as const, record: { token: "t" } },
            expiresAt: "never" as const,
          },
        },
      };

      await expect(
        store.commit((tx) => {
          store.save(tx, connection);
          throw new Error("rolled back");
        }),
      ).rejects.toThrow("rolled back");

      expect(await store.grantOf("c1")).toBeNull();
      expect(custody.syncs).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("clears the copies when a connected account is removed", async () => {
    const db = createTestDb();
    try {
      const custody = makeCustodyRecorder();
      const registry = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db.db),
      });
      registry.register({ ...makePasteTalk().descriptor, custody });
      const conn = await registry.giveGrant("fake-telegram", undefined, "bot", credential);
      expect(custody.syncs).toHaveLength(1);

      await registry.remove(conn.id);

      expect(custody.clears).toBe(1);
    } finally {
      db.close();
    }
  });

  it("loads without waiting for a kind's copy to be written", async () => {
    const db = createTestDb();
    try {
      const first = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db.db),
      });
      first.register({ ...makePasteTalk().descriptor, custody: makeCustodyRecorder() });
      await first.giveGrant("fake-telegram", undefined, "bot", credential);

      const second = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db.db),
      });
      // A copy whose tool never answers, as `gh` checking a token on a cut network.
      second.register({
        ...makePasteTalk().descriptor,
        custody: { sync: () => new Promise<void>(() => {}), clear: async () => {} },
      });
      await second.load();

      expect(second.find("fake-telegram")[0].auth.grants().bot).toBe("authorized");
    } finally {
      db.close();
    }
  });

  it("writes the copies again from the store at load", async () => {
    const db = createTestDb();
    try {
      const first = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db.db),
      });
      first.register({ ...makePasteTalk().descriptor, custody: makeCustodyRecorder() });
      await first.giveGrant("fake-telegram", undefined, "bot", credential, { botId: "1" });

      const custody = makeCustodyRecorder();
      const second = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db.db),
      });
      second.register({ ...makePasteTalk().descriptor, custody });
      await second.load();
      await second.getRepository().settled();

      expect(custody.syncs).toEqual([{ material: { token: "t" }, profile: { botId: "1" } }]);
    } finally {
      db.close();
    }
  });
});

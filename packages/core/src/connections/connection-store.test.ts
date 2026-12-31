// Seam under test: the copies of a credential (credential-copies.ts) follow what
// the store committed, never what the registry only meant to save.

import { describe, expect, it } from "@rstest/core";
import { createLogger } from "../logger.js";
import { createTestDb } from "../test/db.js";
import { ConnectionStore } from "./connection-store.js";
import { ConnectionRegistry } from "./registry.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import { copying, makeCopiesRecorder, makePasteTalk } from "./test-fixtures.js";
import type { Credential } from "./types.js";

const credential: Credential = { material: { token: "t" }, expiresAt: "never" };

describe("ConnectionStore", () => {
  it("writes no copies when the save that would give them rolls back", async () => {
    const db = createTestDb();
    try {
      const told: unknown[] = [];
      const store = new ConnectionStore(
        new DrizzleConnectionsRepository(db.db),
        createLogger("test"),
      );
      store.onCredentialsChanged(new Set(["fake-telegram"]), async () => void told.push("told"));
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
      expect(told).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("clears the copies when they fail to be written, so none shows an older grant", async () => {
    const db = createTestDb();
    try {
      const copies = makeCopiesRecorder();
      const registry = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db.db),
      });
      registry.register(makePasteTalk().descriptor);
      copying(registry, copies);
      const conn = await registry.giveGrant("fake-telegram", undefined, { credential });
      copies.nextSyncError = new Error("disk full");

      await registry.giveGrant("fake-telegram", conn.id, {
        credential: {
          material: { token: "t2" },
          expiresAt: "never",
        },
      });

      expect(copies.clears).toBe(1);
    } finally {
      db.close();
    }
  });

  it("writes no copies for a change they do not show", async () => {
    const db = createTestDb();
    try {
      const copies = makeCopiesRecorder();
      const registry = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db.db),
      });
      registry.register(makePasteTalk().descriptor);
      copying(registry, copies);
      const conn = await registry.giveGrant("fake-telegram", undefined, { credential });

      await registry.getRepository().update(conn.id, (current) => ({
        ...current,
        grant: { ...current.grant, reaches: { platform: "fake-telegram", accountId: "1" } },
      }));

      expect(copies.syncs).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("forgets what a rolled-back transaction saw", async () => {
    const db = createTestDb();
    try {
      const copies = makeCopiesRecorder();
      const registry = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db.db),
      });
      registry.register(makePasteTalk().descriptor);
      copying(registry, copies);
      const conn = await registry.giveGrant("fake-telegram", undefined, { credential });
      const store = registry.getRepository();
      const kept = await store.get(conn.id);
      if (!kept) throw new Error("not kept");

      await expect(
        store.commit((tx) => {
          store.save(tx, { ...kept, grant: { state: "unauthorized" } });
          throw new Error("rolled back");
        }),
      ).rejects.toThrow("rolled back");
      await registry.remove(conn.id);

      expect(copies.clears).toBe(1);
    } finally {
      db.close();
    }
  });

  it("clears the copies when a connected account is removed", async () => {
    const db = createTestDb();
    try {
      const copies = makeCopiesRecorder();
      const registry = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db.db),
      });
      registry.register(makePasteTalk().descriptor);
      copying(registry, copies);
      const conn = await registry.giveGrant("fake-telegram", undefined, { credential });
      expect(copies.syncs).toHaveLength(1);

      await registry.remove(conn.id);

      expect(copies.clears).toBe(1);
    } finally {
      db.close();
    }
  });

  it("waits for every listener of a kind, also after one has failed", async () => {
    const db = createTestDb();
    try {
      const store = new ConnectionStore(
        new DrizzleConnectionsRepository(db.db),
        createLogger("test"),
      );
      const heard: string[] = [];
      store.onCredentialsChanged(new Set(["one"]), async () => {
        throw new Error("failed");
      });
      store.onCredentialsChanged(new Set(["one"]), async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        heard.push("one");
      });
      await store.restore(["one"]);
      expect(heard).toEqual(["one"]);
    } finally {
      db.close();
    }
  });

  it("loads, and connects another kind, without waiting for a kind's copy to be written", async () => {
    const db = createTestDb();
    try {
      const first = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db.db),
      });
      first.register(makePasteTalk().descriptor);
      copying(first, makeCopiesRecorder());
      await first.giveGrant("fake-telegram", undefined, { credential });

      const second = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db.db),
      });
      // A copy whose tool never answers, as `gh` checking a token on a cut network.
      second.register(makePasteTalk().descriptor);
      second.register({ ...makePasteTalk().descriptor, id: "other" });
      copying(second, { sync: () => new Promise<void>(() => {}), clear: async () => {} });
      await second.load();

      expect(second.find("fake-telegram")[0].grantState()).toBe("authorized");
      const other = await second.giveGrant("other", undefined, { credential });
      await second.disconnect(other.id);
    } finally {
      db.close();
    }
  });

  it("clears at load the copies a stop left after the last disconnect", async () => {
    const db = createTestDb();
    try {
      const copies = makeCopiesRecorder();
      const registry = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db.db),
      });
      registry.register(makePasteTalk().descriptor);
      copying(registry, copies);
      await registry.load();
      await registry.getRepository().settled();

      expect(copies.clears).toBe(1);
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
      first.register(makePasteTalk().descriptor);
      copying(first, makeCopiesRecorder());
      await first.giveGrant("fake-telegram", undefined, {
        credential,
        account: { id: "1", name: "1" },
      });

      const copies = makeCopiesRecorder();
      const second = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db.db),
      });
      second.register(makePasteTalk().descriptor);
      copying(second, copies);
      await second.load();
      await second.getRepository().settled();

      expect(copies.syncs).toEqual([{ material: { token: "t" }, account: { id: "1", name: "1" } }]);
    } finally {
      db.close();
    }
  });

  it("writes every account of the kinds that share copies, the one connected first leading", async () => {
    const db = createTestDb();
    try {
      const synced: unknown[] = [];
      const copies = {
        sync: async (accounts: unknown) => void synced.push(accounts),
        clear: async () => void synced.push("clear"),
      };
      const registry = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db.db),
      });
      for (const connectionKind of ["one", "two"])
        registry.register({ ...makePasteTalk().descriptor, id: connectionKind });
      copying(registry, copies, ["one", "two"]);
      const first = await registry.giveGrant("one", undefined, {
        credential,
        account: {
          id: "1",
          name: "one",
        },
      });
      const second = await registry.giveGrant("two", undefined, {
        credential,
        account: {
          id: "2",
          name: "two",
        },
      });
      const [one, two] = ["1", "2"].map((id) => ({ id, name: id === "1" ? "one" : "two" }));
      const [a, b] = [one, two].map((account) => ({ material: { token: "t" }, account }));
      expect(synced).toEqual([[a], [a, b]]);

      // The first one breaks and keeps its place. Once it is gone, the next one leads.
      await registry.getRepository().update(first.id, (kept) => ({
        ...kept,
        grant: { ...kept.grant, state: "degraded", degradedAt: new Date(), degradedReason: "x" },
      }));
      await registry.getRepository().settled();
      expect(synced.at(-1)).toEqual([{ account: one }, b]);
      await registry.remove(first.id);
      expect(synced.at(-1)).toEqual([b]);
      await registry.remove(second.id);
      expect(synced.at(-1)).toBe("clear");
    } finally {
      db.close();
    }
  });
});

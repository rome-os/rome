// Seam under test: ConnectionRegistry.inGroupTurn, the one way a change to a
// connection group runs. Observed through the order work runs in and what
// callers get back.

import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it, rs } from "@rstest/core";
import { createTestDb } from "../test/db.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import { ConnectionRegistry, type GroupTurn } from "./registry.js";
import { makePasteTalk } from "./test-fixtures.js";
import type { Credential } from "./types.js";

const credential: Credential = { material: { token: "t" }, expiresAt: "never" };

function setupRegistry() {
  const db = createTestDb();
  const registry = new ConnectionRegistry({
    repository: new DrizzleConnectionsRepository(db.db),
  });
  const { descriptor } = makePasteTalk();
  registry.register(descriptor);
  return { ...db, registry, kind: descriptor.connectionKind };
}

describe("ConnectionRegistry.inGroupTurn", () => {
  it("runs a grant made inside a turn as part of it, before the next turn", async () => {
    const { registry, kind, close } = setupRegistry();
    const order: string[] = [];
    try {
      const first = registry.inGroupTurn(kind, async (turn) => {
        order.push("turn starts");
        await registry.giveGrant(kind, undefined, "bot", credential, undefined, { turn });
        order.push("granted in turn");
      });
      const next = registry.inGroupTurn(kind, async () => {
        order.push("next turn");
      });
      await Promise.all([first, next]);
      expect(order).toEqual(["turn starts", "granted in turn", "next turn"]);
      expect(registry.find(kind)).toHaveLength(1);
    } finally {
      await registry.stopAll();
      close();
    }
  });

  // The logger reads the session from the async context.
  it("runs each turn in the context of the caller that posted it", async () => {
    const { registry, kind, close } = setupRegistry();
    const session = new AsyncLocalStorage<string>();
    const seen: (string | undefined)[] = [];
    const record = () =>
      registry.inGroupTurn(kind, async () => {
        seen.push(session.getStore());
      });
    try {
      await session.run("A", record);
      await session.run("B", record);
      await record();
      expect(seen).toEqual(["A", "B", undefined]);
    } finally {
      await registry.stopAll();
      close();
    }
  });

  it("refuses a turn that has ended", async () => {
    const { registry, kind, close } = setupRegistry();
    try {
      let held: GroupTurn | undefined;
      await registry.inGroupTurn(kind, async (turn) => {
        held = turn;
      });
      await expect(
        registry.giveGrant(kind, undefined, "bot", credential, undefined, { turn: held }),
      ).rejects.toThrow(/not inside a turn/);
      expect(registry.find(kind)).toHaveLength(0);
    } finally {
      await registry.stopAll();
      close();
    }
  });

  it("hands a failed turn's error back and runs the next turn", async () => {
    const { registry, kind, close } = setupRegistry();
    try {
      await expect(
        registry.inGroupTurn(kind, async () => {
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      await expect(registry.inGroupTurn(kind, async () => "ran")).resolves.toBe("ran");
    } finally {
      await registry.stopAll();
      close();
    }
  });

  it("refuses the turns still queued when Connections stop", async () => {
    const { registry, kind, close } = setupRegistry();
    let release: (() => void) | undefined;
    try {
      const running = registry.inGroupTurn(
        kind,
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      const queued = registry.inGroupTurn(kind, async () => "ran");
      await rs.waitFor(() => expect(release).toBeDefined());
      const stopped = registry.stopAll();
      // The running turn finishes; the queued command is refused when its
      // turn comes, rather than run.
      release?.();
      await running;
      await expect(queued).rejects.toThrow("Connections stopped");
      await stopped;
    } finally {
      release?.();
      close();
    }
  });

  it("refuses the turns queued in every group when Connections stop", async () => {
    const db = createTestDb();
    const registry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(db.db),
    });
    const { descriptor } = makePasteTalk();
    const kinds = ["a", "b", "c", "d"];
    for (const kind of kinds) registry.register({ ...descriptor, connectionKind: kind });
    try {
      const ran: string[] = [];
      const turns = kinds.map((kind) =>
        registry.inGroupTurn(kind, async () => {
          ran.push(kind);
        }),
      );
      await registry.stopAll();
      const settled = await Promise.allSettled(turns);
      expect(settled.map((s) => s.status)).toEqual(kinds.map(() => "rejected"));
      expect(ran).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("puts kinds that exclusions chain together in one group", async () => {
    const db = createTestDb();
    const registry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(db.db),
    });
    const { descriptor } = makePasteTalk();
    const chain: Record<string, string[]> = { a: ["b"], b: ["a", "c"], c: ["b"] };
    for (const [kind, excludes] of Object.entries(chain)) {
      registry.register({ ...descriptor, connectionKind: kind, excludes });
    }
    const order: string[] = [];
    let release: (() => void) | undefined;
    try {
      const first = registry.inGroupTurn("a", async () => {
        order.push("a starts");
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        order.push("a ends");
      });
      await rs.waitFor(() => expect(release).toBeDefined());
      const second = registry.inGroupTurn("c", async () => {
        order.push("c");
      });
      release?.();
      await Promise.all([first, second]);
      expect(order).toEqual(["a starts", "a ends", "c"]);
    } finally {
      release?.();
      await registry.stopAll();
      db.close();
    }
  });

  it("lets a running turn finish before Connections stop, and starts none meanwhile", async () => {
    const { registry, kind, close } = setupRegistry();
    let release: (() => void) | undefined;
    const order: string[] = [];
    try {
      const running = registry.inGroupTurn(kind, async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        order.push("turn ends");
      });
      await rs.waitFor(() => expect(release).toBeDefined());
      const stopped = registry.stopAll().then(() => order.push("stopped"));
      await expect(registry.inGroupTurn(kind, async () => "ran")).rejects.toThrow(
        "Connections stopped",
      );
      release?.();
      await Promise.all([running, stopped]);
      expect(order).toEqual(["turn ends", "stopped"]);
    } finally {
      release?.();
      close();
    }
  });
});

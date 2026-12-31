// A connection is working or broken (docs/design/connections.md). The state
// follows its grant: broken while the platform rejects it, working again once
// access is given again, and neither before any access is given.

import { describe, expect, it } from "@rstest/core";
import { createTestDb } from "../test/db.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import { ConnectionRegistry } from "./registry.js";
import { CredentialRejected, makePasteTalk } from "./test-fixtures.js";
import { calling } from "../test/fake-connections.js";
import { Effect } from "effect";

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function connected() {
  const registry = new ConnectionRegistry({
    repository: new DrizzleConnectionsRepository(createTestDb().db),
  });
  const fx = makePasteTalk();
  registry.register(fx.descriptor, fx);
  const conn = await registry.connect("fake-telegram");
  await registry.giveGrant(conn.connectionKind, conn.id, { credential: fx.validCredential() });
  return { registry, fx, conn };
}

describe("connection state", () => {
  it("is working once its grant is given", async () => {
    const { conn } = await connected();
    expect(conn.state()).toBe("working");
  });

  it("is broken when the platform rejects the grant, and working once fixed", async () => {
    const { registry, fx, conn } = await connected();

    await expect(calling(conn, () => Effect.fail(new CredentialRejected()))).rejects.toBeInstanceOf(
      CredentialRejected,
    );
    await flush();
    expect(conn.state()).toBe("broken");

    await registry.giveGrant(conn.connectionKind, conn.id, { credential: fx.validCredential() });
    expect(conn.state()).toBe("working");
  });

  it("has no state before its grant is given", async () => {
    const registry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(createTestDb().db),
    });
    registry.register(makePasteTalk().descriptor);
    const conn = await registry.connect("fake-telegram");
    expect(conn.state()).toBeNull();
  });
});

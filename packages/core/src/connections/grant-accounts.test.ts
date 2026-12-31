import { describe, expect, it } from "@rstest/core";
import { createTestDb } from "../test/db.js";
import { recordGrantAccounts } from "./grant-accounts.js";
import { convertOlderGrants } from "./older-grants.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import { ConnectionRegistry } from "./registry.js";
import { makePasteTalk } from "./test-fixtures.js";

const SERVICE = "fake-telegram";

/** A ledger whose grants were given before grants named their account, as the
 *  conversion of older grants leaves them. */
async function earlierGrants(botIds: string[]) {
  const db = createTestDb();
  const ledger = new DrizzleConnectionsRepository(db.db);
  const registry = new ConnectionRegistry({ repository: ledger });
  registry.register(makePasteTalk().descriptor);
  const ids: string[] = [];
  for (const [i, botId] of botIds.entries()) {
    const id = `conn-${i}`;
    ledger.save(db.db, {
      id,
      connectionKind: SERVICE,
      label: SERVICE,
      createdAt: new Date(1_000 * (i + 1)),
      grant: {
        state: "authorized",
        credential: {
          material: { kind: "inline", record: { token: `t-${i}` } },
          expiresAt: "never",
        },
        account: { id: botId, name: botId },
      },
    });
    ids.push(id);
  }
  await convertOlderGrants(ledger, registry);
  return { ...db, ledger, registry, ids };
}

describe("recordGrantAccounts", () => {
  it("records the account each held grant reaches", async () => {
    const { ledger, registry, ids, close } = await earlierGrants(["100", "200"]);
    try {
      expect(await recordGrantAccounts(registry)).toBe(2);
      expect((await ledger.grantOf(ids[1]!))?.reaches).toEqual({
        platform: SERVICE,
        accountId: "200",
      });
      expect(await recordGrantAccounts(registry)).toBe(0);
    } finally {
      close();
    }
  });

  it("gives an account two connections reach to the older one", async () => {
    const { ledger, registry, ids, close } = await earlierGrants(["100", "100"]);
    try {
      expect(await recordGrantAccounts(registry)).toBe(1);
      expect((await ledger.grantOf(ids[0]!))?.reaches?.accountId).toBe("100");
      expect((await ledger.grantOf(ids[1]!))?.reaches).toBeUndefined();
    } finally {
      close();
    }
  });

  it("fixes the newer connection once the older one of its account goes", async () => {
    const { registry, ids, close } = await earlierGrants(["100", "100"]);
    try {
      await recordGrantAccounts(registry);
      await registry.load();
      await registry.disconnect(ids[0]!);
      const third = await registry.connectAnother(SERVICE);

      const fixed = await registry.giveGrant(SERVICE, third.id, {
        credential: { material: { token: "t-3" }, expiresAt: "never" },
        account: { id: "100", name: "100" },
      });

      expect(fixed.id).toBe(ids[1]);
    } finally {
      close();
    }
  });
});

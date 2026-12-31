// Seam under test: ConnectionRegistry.giveGrant refusing an account that another
// Connection of the service already holds, directly and through a SetupManager
// setup. Observed through the ledger and the setup state.

import type { Service } from "./service-adapter.js";
import { Effect } from "effect";
import { describe, expect, it } from "@rstest/core";
import { ChannelRecordsRepository } from "../db/repositories/channel-records.js";
import { createTestDb, testAccountLinkOf } from "../test/db.js";
import { platformOf } from "@rome/api-types/platform";
import { AccountAlreadyConnectedError } from "./errors.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import { ConnectionRegistry } from "./registry.js";
import { SetupManager } from "./setup/manager.js";
import type { SetupFn } from "./setup/types.js";
import { makePasteTalk, updateGrant } from "./test-fixtures.js";
import type { Credential } from "./types.js";

const SERVICE = "fake-telegram";

/** The paste-talk descriptor, whose accounts are bots. */
function botIdDescriptor(setup?: SetupFn): Service {
  const { descriptor } = makePasteTalk();
  return setup ? { ...descriptor, signIn: setup } : descriptor;
}

const credentialFor = (token: string): Credential => ({
  material: { token },
  expiresAt: "never",
});

/** A grant of an account that nobody signs in to. */
const ROMES = { noSignIn: true } as const;

function setupRegistry(setup?: SetupFn) {
  const db = createTestDb();
  const ledger = new DrizzleConnectionsRepository(db.db);
  const registry = new ConnectionRegistry({ repository: ledger });
  registry.register(botIdDescriptor(setup), makePasteTalk());
  return { ...db, ledger, registry };
}

describe("ConnectionRegistry.giveGrant account guard", () => {
  it("refuses a fix that reaches another bot, and leaves the Connection as it was", async () => {
    const db = createTestDb();
    const ledger = new DrizzleConnectionsRepository(db.db);
    const events: string[] = [];
    const registry = new ConnectionRegistry({
      repository: ledger,
      onEvent: (_tx, event) => events.push(`${event.kind}:${event.connection.id}`),
    });
    registry.register(botIdDescriptor(), makePasteTalk());
    try {
      const first = await registry.connect(SERVICE);
      await registry.giveGrant(SERVICE, first.id, {
        credential: credentialFor("t-1"),
        account: { id: "100", name: "100" },
        ...ROMES,
      });
      events.length = 0;

      await expect(
        registry.giveGrant(SERVICE, first.id, {
          credential: credentialFor("t-9"),
          account: { id: "900", name: "900" },
          ...ROMES,
        }),
      ).rejects.toThrow(/connected to another account/);

      expect(events).toEqual([]);
      expect(registry.all().map((connection) => connection.id)).toEqual([first!.id]);
      await expect(ledger.grantOf(first.id)).resolves.toMatchObject({
        reaches: { accountId: "100" },
      });
      expect(first.isUnlocked("chat")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("adds a bot beside the first one when a grant addresses no Connection of a kind with several", async () => {
    const { registry, close } = setupRegistry();
    try {
      const first = await registry.connect(SERVICE);
      await registry.giveGrant(SERVICE, first.id, {
        credential: credentialFor("t-1"),
        account: {
          id: "100",
          name: "100",
        },
      });

      const next = await registry.giveGrant(SERVICE, undefined, {
        credential: credentialFor("t-9"),
        account: {
          id: "900",
          name: "900",
        },
      });

      expect(next.id).not.toBe(first.id);
      expect(
        registry
          .all()
          .map((connection) => connection.id)
          .sort(),
      ).toEqual([first.id, next.id].sort());
    } finally {
      close();
    }
  });

  it("reconnects a Connection whose bot was never known with one that cannot be read", async () => {
    const { ledger, registry, close } = setupRegistry();
    try {
      const first = await registry.giveGrant(SERVICE, undefined, {
        credential: credentialFor("t-1"),
      });
      const fixed = await registry.giveGrant(SERVICE, first.id, {
        credential: credentialFor("t-2"),
      });
      expect(fixed.id).toBe(first.id);
      expect(JSON.stringify(await ledger.grantOf(first.id))).toContain('"token":"t-2"');
    } finally {
      close();
    }
  });

  it("connects a first bot that cannot be read", async () => {
    const { ledger, registry, close } = setupRegistry();
    try {
      const first = await registry.giveGrant(SERVICE, undefined, {
        credential: credentialFor("t-1"),
      });
      await expect(ledger.grantOf(first.id)).resolves.toMatchObject({ state: "authorized" });
    } finally {
      close();
    }
  });

  it("refuses a grant that addresses no Connection of a kind of Rome's own account and reaches another bot", async () => {
    const db = createTestDb();
    const registry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(db.db),
    });
    registry.register(botIdDescriptor(), makePasteTalk());
    try {
      const first = await registry.connect(SERVICE);
      await registry.giveGrant(SERVICE, first.id, {
        credential: credentialFor("t-1"),
        account: { id: "100", name: "100" },
        ...ROMES,
      });

      await expect(
        registry.giveGrant(SERVICE, undefined, {
          credential: credentialFor("t-9"),
          account: { id: "900", name: "900" },
          ...ROMES,
        }),
      ).rejects.toThrow(/connected to another account/);
      expect(registry.all().map((connection) => connection.id)).toEqual([first!.id]);
    } finally {
      db.close();
    }
  });

  it("lets the same Connection grant its own bot again", async () => {
    const { ledger, registry, close } = setupRegistry();
    try {
      const first = await registry.connect(SERVICE);
      await registry.giveGrant(SERVICE, first.id, {
        credential: credentialFor("t-1"),
        account: {
          id: "100",
          name: "100",
        },
      });

      await registry.giveGrant(SERVICE, first.id, {
        credential: credentialFor("t-2"),
        account: {
          id: "100",
          name: "100",
        },
      });

      await expect(ledger.grantOf(first.id)).resolves.toMatchObject({
        state: "authorized",
        account: { id: "100", name: "100" },
      });
    } finally {
      close();
    }
  });

  it("replaces the grant whole, so a fix that names no account leaves none behind", async () => {
    const { ledger, registry, close } = setupRegistry();
    try {
      const first = await registry.connect(SERVICE);
      await registry.giveGrant(SERVICE, first.id, {
        credential: credentialFor("t-1"),
        account: { id: "100", name: "100" },
        ...ROMES,
      });
      await updateGrant(ledger, first.id, (current) => ({
        ...current,
        state: "degraded",
        degraded: { at: new Date(0), reason: "token revoked upstream" },
      }));

      await registry.giveGrant(first.connectionKind, first.id, {
        credential: credentialFor("t-2"),
        ...ROMES,
      });

      const grant = await ledger.grantOf(first.id);
      expect(grant).toMatchObject({ state: "authorized" });
      expect(grant?.account).toBeUndefined();
      expect(grant?.reaches).toBeUndefined();
      expect(grant?.degraded).toBeUndefined();
    } finally {
      close();
    }
  });

  it("lets a second Connection grant a different bot", async () => {
    const { ledger, registry, close } = setupRegistry();
    try {
      const first = await registry.connect(SERVICE);
      await registry.giveGrant(SERVICE, first.id, {
        credential: credentialFor("t-1"),
        account: {
          id: "100",
          name: "100",
        },
      });
      const second = await registry.connectAnother(SERVICE);

      await registry.giveGrant(SERVICE, second.id, {
        credential: credentialFor("t-2"),
        account: {
          id: "200",
          name: "200",
        },
      });

      await expect(ledger.grantOf(second.id)).resolves.toMatchObject({
        state: "authorized",
        account: { id: "200", name: "200" },
      });
    } finally {
      close();
    }
  });

  it("lets a second Connection take a bot the first one disconnected", async () => {
    const { ledger, registry, close } = setupRegistry();
    try {
      const first = await registry.connect(SERVICE);
      await registry.giveGrant(SERVICE, first.id, {
        credential: credentialFor("t-1"),
        account: {
          id: "100",
          name: "100",
        },
      });
      await registry.disconnect(first.id);
      const second = await registry.connectAnother(SERVICE);

      await registry.giveGrant(SERVICE, second.id, {
        credential: credentialFor("t-1"),
        account: {
          id: "100",
          name: "100",
        },
      });

      await expect(ledger.grantOf(second.id)).resolves.toMatchObject({
        state: "authorized",
      });
    } finally {
      close();
    }
  });

  it("fixes the Connection that has the bot when a setup for a new one reaches it", async () => {
    const pasteBot: SetupFn = (interact) =>
      Effect.gen(function* () {
        const { token, botId } = yield* interact.prompt({
          fields: [
            { name: "token", label: "Token", secret: true },
            { name: "botId", label: "Bot id", secret: false },
          ],
        });
        return {
          access: { credential: credentialFor(token!), account: { id: botId, name: botId } },
        };
      });
    const { ledger, registry, close } = setupRegistry(pasteBot);
    try {
      const manager = new SetupManager({
        registry,
      });
      const firstSetup = await manager.start({ connectionKind: SERVICE });
      const done = await manager.provideInput(firstSetup.cid, { token: "t-1", botId: "100" });
      expect(done?.state.status).toBe("done");
      const [first] = registry.find(SERVICE);

      const secondSetup = await manager.start({ connectionKind: SERVICE });
      const outcome = await manager.provideInput(secondSetup.cid, { token: "t-1b", botId: "100" });

      expect(outcome?.state).toEqual({ status: "done", grant: { connectionId: first!.id } });
      expect(registry.find(SERVICE)).toHaveLength(1);
      await expect(ledger.grantOf(first!.id)).resolves.toMatchObject({
        credential: { material: { record: { token: "t-1b" } } },
      });
    } finally {
      close();
    }
  });

  it("fails a fix's setup that reaches another bot with the guardian-readable reason", async () => {
    const pasteBot: SetupFn = (interact) =>
      Effect.gen(function* () {
        const { token, botId } = yield* interact.prompt({
          fields: [
            { name: "token", label: "Token", secret: true },
            { name: "botId", label: "Bot id", secret: false },
          ],
        });
        return {
          access: {
            credential: credentialFor(token!),
            account: { id: botId, name: botId },
            ...ROMES,
          },
        };
      });
    const { registry, close } = setupRegistry(pasteBot);
    try {
      const manager = new SetupManager({ registry });
      const connect = await manager.start({ connectionKind: SERVICE });
      await manager.provideInput(connect.cid, { token: "t-1", botId: "100" });
      const [first] = registry.find(SERVICE);

      const fix = await manager.start({ connectionKind: SERVICE, connectionId: first!.id });
      const outcome = await manager.provideInput(fix.cid, { token: "t-9", botId: "900" });

      expect(outcome?.state).toMatchObject({
        status: "failed",
        reason: expect.stringMatching(/connected to another account/),
      });
      expect(registry.all().map((connection) => connection.id)).toEqual([first!.id]);
    } finally {
      close();
    }
  });

  /** Two bots, the first one broken, and what each Connection holds. */
  async function twoBots() {
    const rome = setupRegistry();
    const give = (id: string | undefined, token: string, botId: string, opts = {}) =>
      rome.registry.giveGrant(
        SERVICE,
        id,
        { credential: credentialFor(token), account: { id: botId, name: botId } },
        opts,
      );
    const first = await give(undefined, "t-1", "100", { newConnection: true });
    const second = await give(undefined, "t-2", "200", { newConnection: true });
    await updateGrant(rome.ledger, first.id, (current) => ({
      ...current,
      state: "degraded",
      degraded: { at: new Date(0), reason: "token revoked upstream" },
    }));
    const held = async () =>
      (await rome.ledger.all()).map(({ grant }) => [
        grant.reaches?.accountId,
        grant.state,
        grant.credential?.material.record.token,
      ]);
    return { ...rome, give, first, second, held };
  }

  it("adds the bot no Connection has, also when it was to fix one, which stays broken", async () => {
    const { give, first, held, close } = await twoBots();
    try {
      const added = await give(first.id, "t-3", "300");
      expect(added.id).not.toBe(first.id);
      expect(await held()).toEqual([
        ["100", "degraded", "t-1"],
        ["200", "authorized", "t-2"],
        ["300", "authorized", "t-3"],
      ]);
    } finally {
      close();
    }
  });

  it("fixes the Connection that has the bot, whichever one it was to fix", async () => {
    const { give, first, second, held, close } = await twoBots();
    try {
      expect((await give(first.id, "t-2b", "200")).id).toBe(second.id);
      expect((await give(undefined, "t-1b", "100", { newConnection: true })).id).toBe(first.id);
      expect(await held()).toEqual([
        ["100", "authorized", "t-1b"],
        ["200", "authorized", "t-2b"],
      ]);
    } finally {
      close();
    }
  });

  it("leaves every Connection as it is when a sign-in to Rome reaches a bot none has", async () => {
    const { give, first, held, close } = await twoBots();
    try {
      const before = await held();
      expect((await give(undefined, "t-9", "900", { signIn: true })).id).toBe(first.id);
      expect(await held()).toEqual(before);
    } finally {
      close();
    }
  });

  it("tells a setup that was to fix another Connection which one it is instead of", async () => {
    const pasteBot: SetupFn = (interact) =>
      Effect.map(
        interact.prompt({ fields: [{ name: "botId", label: "Bot id", secret: false }] }),
        ({ botId }) => ({
          access: { credential: credentialFor(`t-${botId}`), account: { id: botId, name: botId } },
        }),
      );
    const { registry, close } = setupRegistry(pasteBot);
    try {
      const manager = new SetupManager({ registry });
      const run = async (botId: string, connectionId?: string) => {
        const { cid } = await manager.start({ connectionKind: SERVICE, connectionId });
        return (await manager.provideInput(cid, { botId }))?.state;
      };
      await run("100");
      const [first] = registry.find(SERVICE);
      const other = await run("900", first!.id);
      const added = registry.find(SERVICE).find(({ id }) => id !== first!.id);
      expect(other).toEqual({
        status: "done",
        grant: { connectionId: added?.id, insteadOf: first!.id },
      });
      expect(await run("100", first!.id)).toEqual({
        status: "done",
        grant: { connectionId: first!.id },
      });
    } finally {
      close();
    }
  });

  it("records the account a grant reaches", async () => {
    const { ledger, registry, close } = setupRegistry();
    try {
      const first = await registry.connect(SERVICE);
      await registry.giveGrant(SERVICE, first.id, {
        credential: credentialFor("t-1"),
        account: {
          id: "100",
          name: "100",
        },
      });
      expect((await ledger.grantOf(first.id))?.reaches).toEqual({
        platform: SERVICE,
        accountId: "100",
      });
    } finally {
      close();
    }
  });

  it("refuses an account a connection of another kind on its platform reaches", async () => {
    const db = createTestDb();
    try {
      const registry = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db.db),
      });
      const { descriptor, messaging } = makePasteTalk();
      registry.register({ ...descriptor, id: "telegram" }, { messaging });
      registry.register({ ...descriptor, id: "telegram_user" }, { messaging });
      const bot = await registry.connect("telegram");
      await registry.giveGrant("telegram", bot.id, {
        credential: credentialFor("t-1"),
        account: {
          id: "100",
          name: "100",
        },
      });
      const user = await registry.connect("telegram_user");

      const refused = registry.giveGrant("telegram_user", user.id, {
        credential: credentialFor("s-1"),
        account: {
          id: "100",
          name: "100",
        },
      });

      await expect(refused).rejects.toMatchObject({
        name: "AccountAlreadyConnectedError",
        connectionId: bot.id,
      });
    } finally {
      db.close();
    }
  });

  it("lets the same id on another platform connect", async () => {
    const db = createTestDb();
    try {
      const registry = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db.db),
      });
      const { descriptor, messaging } = makePasteTalk();
      registry.register({ ...descriptor, id: "feishu" }, { messaging });
      const feishu = await registry.connect("feishu");
      await registry.giveGrant("feishu", feishu.id, {
        credential: credentialFor("t-1"),
        account: {
          id: "100",
          name: "100",
        },
      });
      const lark = await registry.connectAnother("feishu");
      const onLark = { ...credentialFor("t-2"), material: { token: "t-2", domain: "lark" } };

      await registry.giveGrant("feishu", lark.id, {
        credential: onLark,
        account: { id: "100", name: "100" },
      });

      expect(lark.state()).toBe("working");
    } finally {
      db.close();
    }
  });

  it("refuses a fix to another bot on a Connection the boot pass left without an account", async () => {
    const { ledger, registry, close } = setupRegistry();
    try {
      const first = await registry.connect(SERVICE);
      await registry.giveGrant(SERVICE, first.id, {
        credential: credentialFor("t-1"),
        account: { id: "100", name: "100" },
        ...ROMES,
      });
      // As for the later of two connections that reached one account.
      await updateGrant(ledger, first.id, (current) => ({ ...current, reaches: undefined }));
      expect((await ledger.grantOf(first.id))?.account?.id).toBe("100");

      await expect(
        registry.giveGrant(SERVICE, first.id, {
          credential: credentialFor("t-9"),
          account: { id: "900", name: "900" },
          ...ROMES,
        }),
      ).rejects.toThrow(/connected to another account/);
    } finally {
      close();
    }
  });
});

describe("ConnectionRegistry account participants", () => {
  it("hands the account a grant reaches to the mint, and to a later grant", async () => {
    const db = createTestDb();
    const minted: Array<{ kind: string; accountId?: string }> = [];
    const recorded: Array<{ id: string; accountId: string }> = [];
    const registry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(db.db),
      onEvent: (_tx, event) => {
        if (event.kind === "connected") {
          const { connectionKind } = event.connection;
          minted.push({ kind: connectionKind, accountId: event.reaches?.accountId });
        }
        if (event.kind === "fixed" && event.reaches) {
          recorded.push({ id: event.connection.id, accountId: event.reaches.accountId });
        }
      },
    });
    registry.register(botIdDescriptor());
    try {
      await registry.giveGrant(SERVICE, undefined, {
        credential: credentialFor("t-1"),
        account: {
          id: "100",
          name: "100",
        },
      });
      const placeholder = await registry.connectAnother(SERVICE);
      await registry.giveGrant(SERVICE, placeholder.id, {
        credential: credentialFor("t-2"),
        account: {
          id: "200",
          name: "200",
        },
      });

      expect(minted).toEqual([
        { kind: SERVICE, accountId: "100" },
        { kind: SERVICE, accountId: undefined },
      ]);
      expect(recorded).toEqual([{ id: placeholder.id, accountId: "200" }]);
    } finally {
      db.close();
    }
  });
});

describe("ConnectionRegistry account records", () => {
  function recordingRegistry() {
    const db = createTestDb();
    const records = new ChannelRecordsRepository(db.db, testAccountLinkOf);
    const registry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(db.db),
      onEvent: (tx, event) => {
        const { connection } = event;
        if (event.kind === "connected") {
          const record = event.connection;
          records.claim(tx, { ...record, account: event.reaches }, record.createdAt);
        }
        if (event.kind === "fixed" && event.reaches) {
          records.ensureAccount(tx, connection, event.reaches, new Date());
        }
        if (event.kind === "disconnected") records.vacate(tx, connection.id);
      },
    });
    registry.register(botIdDescriptor());
    return { ...db, records, registry };
  }

  it("finds an account's Connection by the live grant that reaches it", async () => {
    const { records, registry, close } = recordingRegistry();
    try {
      const conn = await registry.giveGrant(SERVICE, undefined, {
        credential: credentialFor("t-1"),
        account: {
          id: "100",
          name: "100",
        },
      });
      const account = records.byConnection(conn.id);
      expect(account).toMatchObject({ platformAccountId: "100", connectionId: conn.id });
      expect(records.idOf(conn.id)).toBe(account?.id);
      expect(records.byId(account!.id)?.connectionId).toBe(conn.id);
    } finally {
      close();
    }
  });
});

// Seams under test: the SetupManager public interface — `start`, `state`,
// `activeFor`, `endSetupsOf`, `provideInput`, `cancel`, `stop` — over a fake registry
// whose descriptor declares a setup. We observe re-attach semantics, that the
// terminal write imports into the ADDRESSED connection (never blindly
// find()[0]), and which connects the participant joins — never reaching into
// the manager internals.

import type { Service } from "../service-adapter.js";
import { promised } from "../promised.js";
import { Effect } from "effect";
import { describe, expect, it, rs } from "@rstest/core";
import type { DrizzleTx } from "../../db/index.js";
import { createTestDb } from "../../test/db.js";
import type { ConnectOrigin } from "../connect-origins.js";
import { GrantNotWanted } from "../errors.js";
import { ConnectionRegistry } from "../registry.js";
import { DrizzleConnectionsRepository } from "../repository-db.js";
import { guardianOnly } from "../schemes.js";
import {
  heldAccount,
  makePasteTalk,
  signsIn,
  takesBackWith,
  uncheckedAdapter,
} from "../test-fixtures.js";
import type { Connection, Credential, Account } from "../types.js";
import {
  UnknownKindError,
  SetupManager,
  SetupRefusedError,
  type SetupRegistry,
} from "./manager.js";
import { startConnectionSetup } from "./start.js";
import type { SetupFn } from "./types.js";

/** A stand-in transaction handle for the fake registry's `giveGrant` participant. */
const FAKE_TX = {} as unknown as DrizzleTx;

const CRED: Credential = { material: { token: "t" }, expiresAt: "never" };
const ACCOUNT: Account = { id: "bot-1", name: "rome" };

/** The Discord-shaped setup used across these tests: prompt a token, then
 *  grant credential + account, naming the account that gave the access. A bot
 *  is not that account. */
const discordSetup: SetupFn = (interact) =>
  Effect.gen(function* () {
    const { token } = yield* interact.prompt({
      fields: [{ name: "token", label: "Token", secret: true }],
    });
    return {
      access: { credential: { material: { token }, expiresAt: "never" }, account: ACCOUNT },
    };
  });

/** A setup signed in as the account that gave the access, as WhatsApp's is. */
const ownAccountSetup: SetupFn = (interact) =>
  Effect.gen(function* () {
    yield* interact.prompt({
      fields: [{ name: "token", label: "Token", secret: true }],
    });
    return { access: { credential: CRED, account: { id: "guardian-1", name: "guardian" } } };
  });

const mkConn = (id: string, service = "discord"): Connection =>
  ({ id, service }) as unknown as Connection;

/** A registry double whose `grant` records the terminal write and runs sections
 *  inline. `seed` pre-populates existing connections (for addressed-connection
 *  tests). `mint` stands in for the placeholder mint so the tests can assert
 *  whether a connection was created. */
function fakeRegistry(
  setup: SetupFn | undefined,
  seed: Connection[] = [],
  whose: "rome" | "person" = "rome",
) {
  const origins: Array<ConnectOrigin | undefined> = [];
  const imports: Array<{
    id: string;
    credential: Credential;
    account?: Account;
  }> = [];
  let connected: Connection[] = [...seed];
  const mint = rs.fn((service: string): Connection => {
    const conn = mkConn(`conn-${service}`, service);
    connected = [...connected, conn];
    return conn;
  });
  // One mailbox for the kind, as the real registry's: each turn runs once
  // every turn posted before it has finished.
  let turns: Promise<unknown> = Promise.resolve();
  const disconnecting = new Set<string>();
  const registry: SetupRegistry = {
    wholeService: () => (setup ? { name: "Discord", signIn: setup } : null),
    messagingOf: () => uncheckedAdapter({ whose, features: [], createClient: () => ({}) as never }),
    admitSetup: async ({ connectionId }) => {
      if (!connectionId) return { admitted: true };
      if (disconnecting.has(connectionId)) return { admitted: false, why: "disconnecting" };
      return connected.some((c) => c.id === connectionId)
        ? { admitted: true }
        : { admitted: false, why: "gone" };
    },
    heldOf: async () =>
      connected.map(({ id }) =>
        heldAccount({ material: {}, expiresAt: "never" }, { connection: id }),
      ),
    inGroup: (_kind, work) => {
      const turn = turns.then(work);
      turns = turn.catch(() => {});
      return turn;
    },
    giveGrant: (service, connectionId, { credential, account }, opts) =>
      registry.inGroup(service, async () => {
        // The grant's turn reads `wanted` first, as the real one does.
        if (opts?.wanted && !(await opts.wanted())) throw new GrantNotWanted();
        let conn = connectionId
          ? connected.find((c) => c.id === connectionId)
          : connected.find((c) => c.connectionKind === service);
        if (connectionId && !conn) {
          throw new Error(`Connection "${connectionId}" no longer exists; setup cannot grant.`);
        }
        if (!conn) conn = mint(service);
        // The atomic write: record the credential, then run the joined write
        // exactly as the real `grant` does inside its transaction.
        imports.push({ credential, account, id: conn.id });
        origins.push(opts?.origin?.());
        opts?.inTx?.(FAKE_TX, "c1");
        return conn;
      }),
  };
  /** The connection `id` goes away, as a disconnect that finished. */
  const vanish = (id: string) => {
    connected = connected.filter((c) => c.id !== id);
  };
  return { registry, imports, origins, disconnecting, vanish, connect: mint };
}

/** A participant that records each connect it joins and the write it ran. */
function recordingParticipant() {
  const joined: unknown[] = [];
  const wrote: DrizzleTx[] = [];
  return {
    joined,
    wrote,
    participant: {
      prepare: async (connect: unknown) => {
        joined.push(connect);
        return (tx: DrizzleTx) => void wrote.push(tx);
      },
    },
  };
}

const PLACEHOLDER = { connectionKind: "discord" } as const;

describe("SetupManager", () => {
  it("starts a setup and exposes its initial awaiting-input state", async () => {
    const { registry } = fakeRegistry(discordSetup);
    const mgr = new SetupManager({ registry });
    const started = await mgr.start(PLACEHOLDER);
    expect(started.reattached).toBe(false);
    expect(started.state.status).toBe("awaiting-input");
    expect(mgr.activeFor("discord")).toBe(started.cid);
    expect(mgr.state(started.cid)?.status).toBe("awaiting-input");
  });

  it("tells the setup who started it", async () => {
    let seen: string | undefined;
    const { registry } = fakeRegistry((person, on) =>
      Effect.gen(function* () {
        seen = person.romeCloudAccount;
        return yield* discordSetup(person, on);
      }),
    );
    const mgr = new SetupManager({ registry });
    await mgr.start(PLACEHOLDER, { startedBy: "acct-member" });
    expect(seen).toBe("acct-member");
  });

  it("tells the setup of the connection it fixes before the others", async () => {
    let seen: string[] = [];
    const seed = [mkConn("one", "discord"), mkConn("two", "discord")];
    const { registry } = fakeRegistry(
      (person, on) =>
        Effect.gen(function* () {
          seen = (yield* promised(() => on.held())).map(({ connection }) => connection);
          return yield* discordSetup(person, on);
        }),
      seed,
    );
    await new SetupManager({ registry }).start({ connectionKind: "discord", connectionId: "two" });
    await expect.poll(() => seen).toEqual(["two", "one"]);
  });

  it("starts afresh for a different person, and re-attaches the same person", async () => {
    const { registry } = fakeRegistry(discordSetup);
    const mgr = new SetupManager({ registry });
    const first = await mgr.start(PLACEHOLDER, { startedBy: "acct-a" });
    const again = await mgr.start(PLACEHOLDER, { startedBy: "acct-a" });
    expect(again).toMatchObject({ cid: first.cid, reattached: true });
    const other = await mgr.start(PLACEHOLDER, { startedBy: "acct-b" });
    expect(other.reattached).toBe(false);
    expect(other.cid).not.toBe(first.cid);
    expect(mgr.state(first.cid)?.status).toBe("cancelled");
  });

  it("re-attaches a duplicate start to the live setup (same cid)", async () => {
    const { registry } = fakeRegistry(discordSetup);
    const mgr = new SetupManager({ registry });
    const first = await mgr.start(PLACEHOLDER);
    const second = await mgr.start(PLACEHOLDER);
    expect(second.reattached).toBe(true);
    expect(second.cid).toBe(first.cid);
  });

  it("force-starts a fresh setup, cancelling the prior one", async () => {
    const { registry } = fakeRegistry(discordSetup);
    const mgr = new SetupManager({ registry });
    const first = await mgr.start(PLACEHOLDER);
    const forced = await mgr.start(PLACEHOLDER, { force: true });
    expect(forced.cid).not.toBe(first.cid);
    expect(mgr.state(first.cid)).toEqual({ status: "cancelled" });
    expect(mgr.activeFor("discord")).toBe(forced.cid);
  });

  it("placeholder flow: mints the connection and imports, joining nothing for a bot", async () => {
    const { registry, imports, connect } = fakeRegistry(discordSetup);
    const { participant, joined } = recordingParticipant();
    const mgr = new SetupManager({ registry, participant });
    const started = await mgr.start(PLACEHOLDER);
    const outcome = await mgr.provideInput(started.cid, { token: "abc" })!;
    expect(outcome.state.status).toBe("done");
    expect(connect).toHaveBeenCalledTimes(1);
    expect(imports).toEqual([
      {
        credential: { material: { token: "abc" }, expiresAt: "never" },
        account: ACCOUNT,

        id: "conn-discord",
      },
    ]);
    expect(joined).toEqual([]);
  });

  it("joins the connect of a person's own account, in its write", async () => {
    const { registry, imports } = fakeRegistry(ownAccountSetup, [], "person");
    const { participant, joined, wrote } = recordingParticipant();
    const mgr = new SetupManager({ registry, participant });
    const started = await mgr.start(PLACEHOLDER);
    const outcome = await mgr.provideInput(started.cid, { token: "abc" })!;
    expect(outcome.state.status).toBe("done");
    expect(imports).toHaveLength(1);
    expect(joined).toEqual([{ platform: "discord", accountId: "guardian-1" }]);
    expect(wrote).toEqual([FAKE_TX]);
  });

  it("imports into the ADDRESSED connection, never find()[0]", async () => {
    // Two connections for the same service; setup targets the SECOND.
    const { registry, imports, connect } = fakeRegistry(discordSetup, [
      mkConn("conn-A"),
      mkConn("conn-B"),
    ]);
    const mgr = new SetupManager({ registry });
    const started = await mgr.start({ connectionKind: "discord", connectionId: "conn-B" });
    expect(mgr.activeFor("conn-B")).toBe(started.cid);
    await mgr.provideInput(started.cid, { token: "abc" })!;
    expect(connect).not.toHaveBeenCalled();
    expect(imports.map((i) => i.id)).toEqual(["conn-B"]);
  });

  it("fails the setup when the addressed connection has vanished (no resurrection)", async () => {
    const { registry, imports, vanish, connect } = fakeRegistry(discordSetup, [mkConn("gone")]);
    const mgr = new SetupManager({ registry });
    const started = await mgr.start({ connectionKind: "discord", connectionId: "gone" });
    vanish("gone");
    const outcome = await mgr.provideInput(started.cid, { token: "abc" })!;
    expect(outcome.state.status).toBe("failed");
    expect(connect).not.toHaveBeenCalled();
    expect(imports).toEqual([]);
  });

  it("gives each setup's grant where that setup started, whichever started last", async () => {
    const { registry, origins } = fakeRegistry(discordSetup, [mkConn("conn-A"), mkConn("conn-B")]);
    const mgr = new SetupManager({ registry });
    const a = await mgr.start(
      { connectionKind: "discord", connectionId: "conn-A" },
      {
        origin: { owner: "guardian", chatId: "chat-a" },
      },
    );
    await mgr.start(
      { connectionKind: "discord", connectionId: "conn-B" },
      {
        origin: { owner: "guardian", chatId: "chat-b" },
      },
    );
    await mgr.provideInput(a.cid, { token: "abc" });
    expect(origins).toEqual([{ owner: "guardian", chatId: "chat-a" }]);
  });

  it("grants when the cancel is posted after the setup's grant", async () => {
    const { registry, imports } = fakeRegistry(discordSetup);
    const mgr = new SetupManager({ registry });
    const started = await mgr.start(PLACEHOLDER);
    // A turn before the grant holds the mailbox until the cancel is posted.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let enqueued!: () => void;
    const granted = new Promise<void>((resolve) => {
      enqueued = resolve;
    });
    const giveGrant = registry.giveGrant;
    registry.giveGrant = (...args) => {
      void registry.inGroup("discord", () => gate);
      const connection = giveGrant(...args);
      enqueued();
      return connection;
    };
    const input = mgr.provideInput(started.cid, { token: "abc" })!;
    await granted;
    const cancelled = mgr.cancel(started.cid)!;
    release();
    expect((await input).state.status).toBe("done");
    expect((await cancelled).status).toBe("done");
    expect(imports).toHaveLength(1);
  });

  it("refuses a second answer sent for a form the first one already answered", async () => {
    const answered: string[] = [];
    const { registry } = fakeRegistry((interact) =>
      Effect.gen(function* () {
        for (const step of ["mode", "secret"]) {
          const { value } = yield* interact.prompt({
            fields: [{ name: "value", label: step, secret: false }],
          });
          answered.push(`${step}=${value}`);
        }
        return { access: { credential: CRED, account: ACCOUNT } };
      }),
    );
    const mgr = new SetupManager({ registry });
    const started = await mgr.start(PLACEHOLDER);
    const first = mgr.provideInput(started.cid, { value: "manual" })!;
    const repeat = mgr.provideInput(started.cid, { value: "manual" })!;
    expect((await first).accepted).toBe(true);
    expect(await repeat).toMatchObject({ accepted: false, state: { status: "awaiting-input" } });
    expect(answered).toEqual(["mode=manual"]);
  });

  it("refuses an answer sent for a form that has passed when it arrives after the next one shows", async () => {
    const answered: string[] = [];
    const { registry } = fakeRegistry((interact) =>
      Effect.gen(function* () {
        for (const step of ["mode", "secret"]) {
          const { value } = yield* interact.prompt({
            fields: [{ name: "value", label: step, secret: false }],
          });
          answered.push(`${step}=${value}`);
        }
        return { access: { credential: CRED, account: ACCOUNT } };
      }),
    );
    const mgr = new SetupManager({ registry });
    const started = await mgr.start(PLACEHOLDER);
    const shown = started.state;
    if (shown.status !== "awaiting-input") throw new Error("expected a form");
    // A second tab answers the first form; the first tab's answer to that
    // form arrives once the second form shows.
    const ahead = await mgr.provideInput(started.cid, { value: "manual" }, shown.step)!;
    expect(ahead.state).toMatchObject({ status: "awaiting-input", step: shown.step + 1 });
    const late = await mgr.provideInput(started.cid, { value: "manual" }, shown.step)!;
    expect(late).toMatchObject({ accepted: false, reason: "That step has passed." });
    expect(answered).toEqual(["mode=manual"]);
  });

  it("ends the setups of a connection being disconnected, and takes no new one", async () => {
    const { registry, disconnecting } = fakeRegistry(discordSetup, [mkConn("conn-A")]);
    const mgr = new SetupManager({ registry });
    const target = { connectionKind: "discord", connectionId: "conn-A" };
    const started = await mgr.start(target);
    disconnecting.add("conn-A");
    mgr.endSetupsOf("conn-A");
    expect(mgr.state(started.cid)).toEqual({ status: "cancelled" });
    expect(mgr.activeFor("conn-A")).toBeNull();
    await expect(mgr.start(target)).rejects.toBeInstanceOf(SetupRefusedError);
  });

  it("sends a return leg back to the page of the start before it", async () => {
    const { registry } = fakeRegistry((interact) =>
      Effect.gen(function* () {
        yield* interact.redirect("https://broker.example/authorize?state=s1");
        return { access: { credential: CRED, account: ACCOUNT } };
      }),
    );
    const mgr = new SetupManager({ registry });
    await mgr.start(PLACEHOLDER, { returnOrigin: "https://old.example" });
    const reattached = mgr.start(PLACEHOLDER, { returnOrigin: "https://new.example" });
    const resumed = mgr.provideReturnByState("s1", { state: "s1" })!;
    await reattached;
    expect(await resumed.outcome).toMatchObject({
      accepted: true,
      returnOrigin: "https://new.example",
    });
  });

  it("begins fresh after an explicit cancel", async () => {
    const { registry } = fakeRegistry(discordSetup);
    const mgr = new SetupManager({ registry });
    const first = await mgr.start(PLACEHOLDER);
    await mgr.cancel(first.cid);
    expect(mgr.activeFor("discord")).toBeNull();
    const second = await mgr.start(PLACEHOLDER);
    expect(second.cid).not.toBe(first.cid);
    expect(second.reattached).toBe(false);
  });

  it("serializes concurrent forced starts so exactly one setup stays active", async () => {
    const { registry } = fakeRegistry(discordSetup);
    const mgr = new SetupManager({ registry });
    const first = await mgr.start(PLACEHOLDER);

    // Two forced starts fired concurrently must not both survive.
    const [a, b] = await Promise.all([
      mgr.start(PLACEHOLDER, { force: true }),
      mgr.start(PLACEHOLDER, { force: true }),
    ]);

    const active = mgr.activeFor("discord");
    expect(active).toBeTruthy();
    // The active one is one of the two; every other session is terminal.
    const cids = [first.cid, a.cid, b.cid];
    expect(cids).toContain(active);
    for (const cid of cids) {
      if (cid !== active) expect(mgr.state(cid)).toEqual({ status: "cancelled" });
    }
    // Exactly one non-terminal session across all three starts.
    const liveCount = cids.filter((cid) => mgr.state(cid)?.status !== "cancelled").length;
    expect(liveCount).toBe(1);
  });

  /** A setup whose redirect URL comes only once `opened` is released, as
   *  an OAuth setup's does while it asks the broker for a link. */
  function slowRedirectSetup() {
    const opens: Array<() => void> = [];
    let made = 0;
    const setup: SetupFn = (interact) =>
      Effect.gen(function* () {
        const n = ++made;
        yield* promised(() => new Promise<void>((resolve) => opens.push(resolve)));
        yield* interact.redirect(`https://broker.example/authorize?state=s${n}`);
        return {
          access: {
            credential: { material: { token: "t" }, expiresAt: "never" },
            account: ACCOUNT,
          },
        };
      });
    /** Releases the link of the `i`th setup once that setup asks for it. */
    const open = async (i: number) => {
      await rs.waitFor(() => expect(opens[i]).toBeDefined());
      opens[i]!();
    };
    return { setup, open };
  }

  it("never leaves a setup cancelled while it made its link waiting on that link", async () => {
    const { setup, open } = slowRedirectSetup();
    const { registry } = fakeRegistry(setup);
    const mgr = new SetupManager({ registry });
    const started = mgr.start(PLACEHOLDER);
    await rs.waitFor(() => expect(mgr.activeFor("discord")).toBeTruthy());
    const cid = mgr.activeFor("discord")!;
    const cancelled = mgr.cancel(cid)!;
    await open(0);
    await started;
    expect(await cancelled).toEqual({ status: "cancelled" });
    expect(mgr.state(cid)).toEqual({ status: "cancelled" });
  });

  it("answers a start that joins a setup still making its link with that link", async () => {
    const { setup, open } = slowRedirectSetup();
    const { registry } = fakeRegistry(setup);
    const mgr = new SetupManager({ registry });
    const a = mgr.start(PLACEHOLDER);
    const b = mgr.start(PLACEHOLDER);
    await open(0);
    const [first, second] = await Promise.all([a, b]);
    expect(second.cid).toBe(first.cid);
    expect(second.reattached).toBe(true);
    expect(second.state).toEqual({
      status: "awaiting-redirect",
      url: "https://broker.example/authorize?state=s1",
    });
  });

  it("starts afresh for the same person after a cancel while the link is being made", async () => {
    const { setup, open } = slowRedirectSetup();
    const { registry } = fakeRegistry(setup);
    const mgr = new SetupManager({ registry });
    void mgr.start(PLACEHOLDER);
    await rs.waitFor(() => expect(mgr.activeFor("discord")).toBeTruthy());
    const first = mgr.activeFor("discord")!;
    expect(await mgr.cancel(first)).toEqual({ status: "cancelled" });
    const again = mgr.start(PLACEHOLDER);
    await open(1);
    const second = await again;
    expect(second.reattached).toBe(false);
    expect(second.cid).not.toBe(first);
    // The cancelled setup's link arrives late and changes nothing.
    await open(0);
    expect(mgr.state(first)).toEqual({ status: "cancelled" });
    expect(mgr.activeFor("discord")).toBe(second.cid);
  });

  it("answers a repeat return posted after a cancel with the cancel", async () => {
    const { registry } = fakeRegistry((interact) =>
      Effect.gen(function* () {
        yield* interact.redirect("https://broker.example/authorize?state=s1");
        yield* interact.prompt({ fields: [{ name: "name", label: "Name", secret: false }] });
        return { access: { credential: CRED, account: ACCOUNT } };
      }),
    );
    const mgr = new SetupManager({ registry });
    const started = await mgr.start(PLACEHOLDER);
    expect(await mgr.provideReturnByState("s1", { state: "s1" })!.outcome).toMatchObject({
      accepted: true,
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const busy = registry.inGroup("discord", () => gate);
    const cancelled = mgr.cancel(started.cid)!;
    const repeat = mgr.provideReturnByState("s1", { state: "s1" })!;
    release();
    await Promise.all([busy, cancelled]);
    expect(await repeat.outcome).toMatchObject({
      accepted: false,
      reason: "Setup was cancelled.",
      state: { status: "cancelled" },
    });
  });

  it("answers a start that joins a setup while it grants with how the grant ended", async () => {
    const { registry } = fakeRegistry(discordSetup);
    const mgr = new SetupManager({ registry });
    const started = await mgr.start(PLACEHOLDER);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The join is posted while the setup commits, before its grant's turn.
    let joined!: ReturnType<SetupManager["start"]>;
    const giveGrant = registry.giveGrant;
    registry.giveGrant = (...args) => {
      void registry.inGroup("discord", () => gate);
      joined = mgr.start(PLACEHOLDER);
      return giveGrant(...args);
    };
    void mgr.provideInput(started.cid, { token: "abc" });
    await rs.waitFor(() => expect(joined).toBeDefined());
    release();
    expect(await joined).toMatchObject({
      cid: started.cid,
      reattached: true,
      state: { status: "done" },
    });
  });

  it("answers a join during a grant after a failed step with how the grant ended", async () => {
    const { registry } = fakeRegistry((person) =>
      Effect.gen(function* () {
        const { token } = yield* person.prompt({
          fields: [{ name: "token", label: "Token", secret: true }],
        });
        // An optional lookup that fails, which the setup gets past.
        yield* Effect.ignore(person.step(Effect.fail(new Error("no name"))));
        return {
          access: { credential: { material: { token }, expiresAt: "never" }, account: ACCOUNT },
        };
      }),
    );
    const mgr = new SetupManager({ registry });
    const started = await mgr.start(PLACEHOLDER);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The join is posted while the setup commits, before its grant's turn.
    let joined!: ReturnType<SetupManager["start"]>;
    const giveGrant = registry.giveGrant;
    registry.giveGrant = (...args) => {
      void registry.inGroup("discord", () => gate);
      joined = mgr.start(PLACEHOLDER);
      return giveGrant(...args);
    };
    void mgr.provideInput(started.cid, { token: "abc" });
    await rs.waitFor(() => expect(joined).toBeDefined());
    release();
    expect(await joined).toMatchObject({ cid: started.cid, state: { status: "done" } });
  });

  it("ends every running setup at shutdown, writes no grant, and starts none after", async () => {
    const cleanedUp = { pairing: false, fixing: false };
    let stepSignal: AbortSignal | undefined;
    // A new connection waits at a step whose wait ignores its signal, as
    // WhatsApp's pairing does; a fix waits at a form.
    const setup: SetupFn = (person, on) => {
      const waiting: Effect.Effect<unknown, Error> = on.again
        ? person.prompt({ fields: [{ name: "token", label: "Token", secret: true }] })
        : person.step(
            promised((signal) => {
              stepSignal = signal;
              return new Promise<never>(() => {});
            }),
          );
      return waiting.pipe(
        Effect.as({ access: { credential: CRED, account: ACCOUNT } }),
        Effect.ensuring(
          Effect.sync(() => {
            cleanedUp[on.again ? "fixing" : "pairing"] = true;
          }),
        ),
      );
    };
    const { registry, imports } = fakeRegistry(setup, [mkConn("conn-A")]);
    const mgr = new SetupManager({ registry });
    const pairing = await mgr.start(PLACEHOLDER);
    const fixing = await mgr.start({ connectionKind: "discord", connectionId: "conn-A" });
    expect(pairing.state.status).toBe("presenting");
    expect(fixing.state.status).toBe("awaiting-input");

    await mgr.stop();

    expect(mgr.state(pairing.cid)).toEqual({ status: "cancelled" });
    expect(mgr.state(fixing.cid)).toEqual({ status: "cancelled" });
    expect(stepSignal?.aborted).toBe(true);
    await rs.waitFor(() => expect(cleanedUp).toEqual({ pairing: true, fixing: true }));
    expect(imports).toEqual([]);
    await expect(mgr.start(PLACEHOLDER)).rejects.toBeInstanceOf(SetupRefusedError);
  });

  it("refuses a start whose admission was still running when shutdown began", async () => {
    const { registry } = fakeRegistry(discordSetup);
    let admit!: () => void;
    const admitted = new Promise<void>((resolve) => {
      admit = resolve;
    });
    const admitting = rs.fn(async () => {
      await admitted;
      return { admitted: true } as const;
    });
    const mgr = new SetupManager({ registry: { ...registry, admitSetup: admitting } });
    const starting = mgr.start(PLACEHOLDER);
    await rs.waitFor(() => expect(admitting).toHaveBeenCalled());

    await mgr.stop();
    admit();

    await expect(starting).rejects.toBeInstanceOf(SetupRefusedError);
    expect(mgr.activeFor("discord")).toBeNull();
  });

  it("refuses a reconnect it may not start also when its account cannot be read", async () => {
    const { registry } = fakeRegistry(discordSetup, [mkConn("c1")]);
    const mgr = new SetupManager({
      registry: {
        ...registry,
        admitSetup: async () => ({ admitted: false, why: "stuck" }),
        heldOf: async () => {
          throw new Error("disk I/O error");
        },
      },
    });

    await expect(
      mgr.start({ connectionKind: "discord", connectionId: "c1" }),
    ).rejects.toBeInstanceOf(SetupRefusedError);
  });

  it("waits at shutdown for a replaced setup whose grant is still landing", async () => {
    const { registry } = fakeRegistry(discordSetup);
    let land!: () => void;
    const landing = new Promise<void>((resolve) => {
      land = resolve;
    });
    let granting = false;
    // The grant's turn takes the setup, then the grant lands outside the
    // mailbox, as the real one waits for its copies to settle.
    const mgr = new SetupManager({
      registry: {
        ...registry,
        giveGrant: async (_kind, _id, _access, opts) => {
          const wanted = await registry.inGroup("discord", async () => opts?.wanted?.() ?? true);
          if (!wanted) throw new GrantNotWanted();
          granting = true;
          await landing;
          return mkConn("conn-new");
        },
      },
    });
    const first = await mgr.start(PLACEHOLDER);
    void mgr.provideInput(first.cid, { token: "abc" });
    await rs.waitFor(() => expect(granting).toBe(true));
    await mgr.start(PLACEHOLDER, { force: true });

    let stopped = false;
    const stopping = mgr.stop().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(stopped).toBe(false);
    land();
    await stopping;
    expect(mgr.state(first.cid)?.status).toBe("done");
  });

  it("refuses a start after shutdown without reaching the registry", async () => {
    const { registry } = fakeRegistry(discordSetup);
    const admitting = rs.fn(registry.admitSetup);
    const entering = rs.fn();
    const mgr = new SetupManager({
      registry: {
        ...registry,
        admitSetup: admitting,
        inGroup: (kind, work) => {
          entering();
          return registry.inGroup(kind, work);
        },
      },
    });
    await mgr.stop();
    await expect(mgr.start(PLACEHOLDER)).rejects.toBeInstanceOf(SetupRefusedError);
    expect(entering).not.toHaveBeenCalled();
    expect(admitting).not.toHaveBeenCalled();
  });

  it("throws UnknownKindError for a kind that is not registered", async () => {
    const { registry } = fakeRegistry(undefined);
    const mgr = new SetupManager({ registry });
    await expect(mgr.start(PLACEHOLDER)).rejects.toBeInstanceOf(UnknownKindError);
  });
});

describe("SetupManager over the registry's mailbox", () => {
  /** A registry with the paste-talk kind, whose setup asks for a token and
   *  whose disconnect operation waits for `farewell`. */
  function pasteRegistry(farewell: Promise<void> = Promise.resolve()) {
    const db = createTestDb();
    const { descriptor, messaging } = makePasteTalk();
    const registry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(db.db),
    });
    registry.register(
      {
        ...descriptor,
        revoke: takesBackWith(() => farewell),
        signIn: (interact) =>
          Effect.gen(function* () {
            const { token } = yield* interact.prompt({
              fields: [{ name: "token", label: "T", secret: true }],
            });
            return {
              access: { credential: { material: { token }, expiresAt: "never" }, account: ACCOUNT },
            };
          }),
      },
      { messaging },
    );
    const mgr = new SetupManager({ registry });
    const deps = { registry, manager: mgr, offered: async () => true };
    return { db, registry, mgr, deps, kind: descriptor.id };
  }

  it("refuses a start by kind while Rome's own account of it is being disconnected", async () => {
    let release!: () => void;
    const { db, registry, mgr, deps, kind } = pasteRegistry(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    signsIn(registry.wholeService(kind)!, false);
    try {
      const first = await mgr.start({ connectionKind: kind });
      await mgr.provideInput(first.cid, { token: "abc" });
      const [connection] = registry.find(kind);
      const disconnected = registry.disconnect(connection!.id);
      await rs.waitFor(() => expect(connection!.state()).toBeNull());
      expect(await startConnectionSetup(deps, { idOrKind: kind })).toMatchObject({
        status: "refused",
        code: 409,
        error: expect.stringMatching(
          /is being disconnected\. Connect it again once that finishes\./,
        ),
      });
      release();
      await disconnected;
    } finally {
      db.close();
    }
  });

  it("connects a new connection by kind, which a kind of Rome's own account takes only while it holds none", async () => {
    const { db, registry, mgr, kind } = pasteRegistry();
    signsIn(registry.wholeService(kind)!, false);
    try {
      // Two people connect the kind while it holds none.
      const one = await mgr.start({ connectionKind: kind }, { startedBy: "a" });
      const other = await mgr.start({ connectionKind: kind }, { startedBy: "b" });
      expect(mgr.state(one.cid)).toEqual({ status: "cancelled" });
      await mgr.provideInput(other.cid, { token: "abc" });
      const [connection] = registry.find(kind);

      // A start by kind is a new connection, not a fix of the one held.
      await expect(mgr.start({ connectionKind: kind })).rejects.toThrow(
        /already has a .* connection\. Fix it, or disconnect it first\./,
      );
      // Fixing it names it.
      const fix = await mgr.start({ connectionKind: kind, connectionId: connection!.id });
      await mgr.provideInput(fix.cid, { token: "def" });
      expect(registry.find(kind)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("refuses the grant of a new connection when the kind came to hold one after its start", async () => {
    const { db, registry, mgr, kind } = pasteRegistry();
    try {
      const first = await mgr.start({ connectionKind: kind }, { startedBy: "a" });
      // Another way in, such as a second Rome window keyed apart, while the
      // kind still holds none: only the grant can tell.
      await registry.giveGrant(
        kind,
        undefined,
        {
          credential: {
            material: { token: "first" },
            expiresAt: "never",
          },
          noSignIn: true,
        },
        { newConnection: true },
      );

      const outcome = await mgr.provideInput(first.cid, { token: "second" });

      expect(outcome?.state).toEqual({
        status: "failed",
        reason: expect.stringMatching(/already has a .* connection/),
      });
      expect(registry.find(kind)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("refuses a reconnect when the account cannot be read, and starts nothing", async () => {
    const { db, registry, mgr, deps, kind } = pasteRegistry();
    try {
      const first = await mgr.start({ connectionKind: kind });
      await mgr.provideInput(first.cid, { token: "abc" });
      const [connection] = registry.find(kind);
      rs.spyOn(registry, "grantOf").mockRejectedValueOnce(new Error("read failed"));
      expect(await startConnectionSetup(deps, { idOrKind: connection!.id })).toMatchObject({
        status: "refused",
        code: 409,
      });
      expect(mgr.activeFor(connection!.id)).toBeNull();
    } finally {
      db.close();
    }
  });

  it("orders a rejoin through the start helper before a cancel posted after it", async () => {
    const { db, registry, mgr, deps, kind } = pasteRegistry();
    try {
      const first = await mgr.start({ connectionKind: kind });
      await mgr.provideInput(first.cid, { token: "abc" });
      const [connection] = registry.find(kind);
      const request = { idOrKind: connection!.id, startedBy: "guardian" };
      const live = await startConnectionSetup(deps, request);
      if (live.status !== "started") throw new Error("the reconnect did not start");
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const busy = registry.inGroup(kind, () => gate);
      const rejoin = startConnectionSetup(deps, request);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const cancelled = mgr.cancel(live.started.cid)!;
      release();
      await Promise.all([busy, rejoin, cancelled]);
      expect(mgr.activeFor(connection!.id)).toBeNull();
    } finally {
      db.close();
    }
  });

  it("writes nothing when a cancel is posted before the setup's grant", async () => {
    const db = createTestDb();
    try {
      const { descriptor, messaging } = makePasteTalk();
      const registry = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db.db),
      });
      registry.register(
        {
          ...descriptor,
          signIn: (interact) =>
            Effect.gen(function* () {
              const { token } = yield* interact.prompt({
                fields: [{ name: "token", label: "T", secret: true }],
              });
              return {
                access: {
                  credential: { material: { token }, expiresAt: "never" },
                  account: ACCOUNT,
                },
              };
            }),
        },
        { messaging },
      );
      const mgr = new SetupManager({ registry });
      const kind = descriptor.id;
      const started = await mgr.start({ connectionKind: kind });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const busy = registry.inGroup(kind, () => gate);
      const input = mgr.provideInput(started.cid, { token: "abc" })!;
      const cancelled = mgr.cancel(started.cid)!;
      release();
      await Promise.all([busy, input, cancelled]);
      expect(mgr.state(started.cid)).toEqual({ status: "cancelled" });
      expect(registry.find(kind)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("ends a setup on a connection in its disconnect's turn and refuses a start after", async () => {
    const db = createTestDb();
    try {
      const { descriptor, messaging } = makePasteTalk();
      const registry = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(db.db),
      });
      registry.register(
        {
          ...descriptor,
          signIn: (interact) =>
            Effect.gen(function* () {
              const { token } = yield* interact.prompt({
                fields: [{ name: "token", label: "T", secret: true }],
              });
              return {
                access: {
                  credential: { material: { token }, expiresAt: "never" },
                  account: ACCOUNT,
                },
              };
            }),
        },
        { messaging },
      );
      const mgr = new SetupManager({ registry });
      const kind = descriptor.id;
      const first = await mgr.start({ connectionKind: kind });
      await mgr.provideInput(first.cid, { token: "abc" });
      const [connection] = registry.find(kind);
      const target = { connectionKind: kind, connectionId: connection!.id };
      const reconnect = await mgr.start(target);
      let refused: Promise<unknown> | undefined;
      await registry.disconnect(connection!.id, {
        disconnecting: () => {
          mgr.endSetupsOf(connection!.id);
          refused = mgr.start(target);
        },
      });
      expect(mgr.state(reconnect.cid)).toEqual({ status: "cancelled" });
      await expect(refused).rejects.toBeInstanceOf(SetupRefusedError);
      expect(registry.find(kind)).toEqual([]);
    } finally {
      db.close();
    }
  });
});

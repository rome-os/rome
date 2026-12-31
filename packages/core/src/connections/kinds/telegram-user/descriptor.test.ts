// The Telegram-user descriptor. Layers under test:
//   1. material round-trip (settings ⇄ SecretRecord, incl. apiId stringify +
//      nullable username), descriptor shape, the route-driven session scheme
//      (grant throws, renewal refused) — pure.
//   2. fault mapping — a fake TelegramUserAdapter (rs.mock) lets us drive a
//      start rejection and a send failure; the real
//      isTelegramUserSessionRejected classifier (imported unmocked) decides
//      CredentialRejected{ grant: "session" } vs. Disconnected.
//   3. the in-epoch session probe — the fake adapter's probe()
//      throws on demand; an auth failure degrades the grant within one interval,
//      a network failure is silent, the timer dies with the epoch, and a
//      superseded epoch's late probe cannot degrade the fresh grant.
//
// The real TelegramUserAdapter builds a GramJS TelegramClient with no injectable
// transport seam (see telegram-user.test.ts), so we mock the adapter module and
// pin the descriptor's own mapping arithmetic here.

import { accessOf } from "../../access.js";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { fakeKit, driven, type DrivenTalker } from "../../test-fixtures.js";
import type { ChatId, OutgoingMessage, ChannelMessage } from "@rome-os/app-runtime";
import { createTestDb } from "../../../test/db.js";
import { installTestClock } from "../../../test/kit/index.js";
import { DrizzleConnectionsRepository } from "../../repository-db.js";
import { ConnectionRegistry } from "../../registry.js";
import { CredentialRejected, Disconnected } from "../../errors.js";
import type { Credential, ProfileRecord, SecretRecord } from "../../types.js";
import * as telegramUserModule from "./telegram-user.js" with { rstest: "importActual" };
import { type ReceiveFault } from "../../messaging/adapter.js";
import { describeMessagingAdapter } from "../../../test/messaging-adapter-suite.js";
import type { Message } from "../../messaging/message.js";

const fakeState: {
  startError: Error | null;
  sendError: Error | null;
  stopped: boolean;
  sent: Array<{ chatId: ChatId; message: OutgoingMessage }>;
  /** Error the fake probe() throws on its next tick (null → session healthy). */
  probeError: Error | null;
  /** Count of probes, the one at the start included. */
  probeCalls: number;
  /** Where the adapter hands its messages, once it listens. */
  inbound: ((msg: ChannelMessage) => void) | null;
  /** What the fake saveIncomingAttachments was asked to materialize. */
  materialized: ChannelMessage[];
  /** When set, probe() awaits this instead of resolving — lets a test hold a
   *  probe in flight across a re-login and release it afterward. */
  probeGate: Promise<void> | null;
} = {
  startError: null,
  sendError: null,
  stopped: false,
  sent: [],
  probeError: null,
  probeCalls: 0,
  inbound: null,
  materialized: [],
  probeGate: null,
};

rs.mock("./telegram-user.js", () => {
  // Keep the real classifier + error class; only replace the adapter transport.
  return {
    ...telegramUserModule,
    TelegramUserAdapter: class {
      connection = Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.sync(() => (fakeState.stopped = true)));
        if (fakeState.startError) yield* Effect.fail(fakeState.startError);
      });
      probe = Effect.gen(function* () {
        fakeState.probeCalls += 1;
        const gate = fakeState.probeGate;
        if (gate) yield* Effect.promise(() => gate);
        if (fakeState.probeError) yield* Effect.fail(fakeState.probeError);
      });
      listen(deliver: (msg: ChannelMessage) => void): void {
        fakeState.inbound = deliver;
      }
      send(chatId: ChatId, message: OutgoingMessage) {
        if (fakeState.sendError) return Effect.fail(fakeState.sendError);
        fakeState.sent.push({ chatId, message });
        return Effect.succeed({ chatId, messageId: "sent-1" });
      }
      async saveIncomingAttachments(msg: ChannelMessage): Promise<unknown[]> {
        fakeState.materialized.push(msg);
        return msg.attachments;
      }
    },
  };
});

const { TelegramUserSessionNotAuthorizedError } = await import("./telegram-user.js");
const {
  makeTelegramUserDescriptor,
  telegramUserMaterialFromSettings,
  telegramUserProfileFromSettings,
  telegramUserSettingsFromMaterial,
  telegramUserMessaging,
} = await import("./descriptor.js");

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

const SETTINGS = {
  apiId: 12345,
  apiHash: "hash-secret",
  sessionString: "sess-abc",
  phoneNumber: "+10000000000",
  userId: "u-1",
  username: "@me",
  displayName: "Me",
  connectedAt: "2026-01-01T00:00:00.000Z",
};

const validCred = () => ({
  material: telegramUserMaterialFromSettings(SETTINGS),
  expiresAt: "never" as const,
});

/** A GramJS-shaped RPC error: carries `code` and `errorMessage`. */
function rpcError(code: number | undefined, errorMessage: string): Error {
  return Object.assign(new Error(errorMessage), { code, errorMessage });
}

function buildTalker(deps: Parameters<typeof makeTelegramUserDescriptor>[0] = {}): {
  talker: DrivenTalker;
  faults: ReceiveFault[];
  start: () => void;
} {
  const messaging = telegramUserMessaging(deps);
  const talker = driven(messaging.createClient(validCred(), fakeKit().kit));
  const faults: ReceiveFault[] = [];
  return {
    talker,
    faults,
    start: () =>
      talker.start(
        () => {},
        (err) => faults.push(err),
      ),
  };
}

beforeEach(() => {
  fakeState.startError = null;
  fakeState.sendError = null;
  fakeState.stopped = false;
  fakeState.sent = [];
  fakeState.probeError = null;
  fakeState.probeCalls = 0;
  fakeState.inbound = null;
  fakeState.materialized = [];
  fakeState.probeGate = null;
});

describe("telegram_user material round-trip", () => {
  it("serializes settings to a flat SecretRecord and back losslessly", () => {
    const material = telegramUserMaterialFromSettings(SETTINGS);
    expect(material.apiId).toBe("12345"); // stringified
    expect(material.username).toBe("@me");
    expect(telegramUserSettingsFromMaterial(material)).toEqual(SETTINGS);
  });

  it("round-trips a null username through the empty string", () => {
    const material = telegramUserMaterialFromSettings({ ...SETTINGS, username: null });
    expect(material.username).toBe("");
    expect(telegramUserSettingsFromMaterial(material).username).toBeNull();
  });
});

describe("telegram_user descriptor shape", () => {
  it("session scheme: only the guardian renews it", async () => {
    const scheme = accessOf(makeTelegramUserDescriptor());
    await expect(
      Effect.runPromise(scheme.renewAccess({ material: {}, expiresAt: "never" }, undefined)),
    ).rejects.toBeInstanceOf(CredentialRejected);
  });

  it("exposes inbound media and returns an awaitable stop()", async () => {
    const h = buildTalker();
    h.start();
    const message = {
      channel: "telegram_user",
      direction: "inbound",
      messageId: "message-1",
      chatId: "dialog-1" as ChatId,
      senderId: "999",
      text: "hi",
      attachments: [],
      timestamp: new Date(),
    } satisfies ChannelMessage;
    await expect(h.talker.attachments?.save(message)).resolves.toEqual([]);
    // The ChannelMessage reaches the transport as it is, with no `raw` to unwrap.
    expect(fakeState.materialized).toStrictEqual([message]);
    const stopped = h.talker.stop();
    expect(stopped).toBeInstanceOf(Promise);
    await stopped;
    expect(fakeState.stopped).toBe(true);
  });
});

describe("telegram_user inbound delivery", () => {
  it("delivers the transport's ChannelMessage as it is, field for field", async () => {
    const messaging = telegramUserMessaging();
    const talker = driven(messaging.createClient(validCred(), fakeKit().kit));
    const delivered: unknown[] = [];
    talker.start(
      (msg) => void delivered.push(msg),
      () => {},
    );
    const raw = { id: 7, out: false };
    const message: ChannelMessage = {
      channel: "telegram_user",
      direction: "inbound",
      messageId: "7",
      chatId: "-100555" as ChatId,
      senderId: "111",
      senderDisplayName: "111",
      text: "see this",
      attachments: [{ type: "document" }],
      timestamp: new Date(1_700_000_000_000),
      replyTo: { messageId: "5" },
      thread: { kind: "group" },
      raw,
    };
    fakeState.inbound!(message);

    expect(delivered).toStrictEqual([
      {
        channel: "telegram_user",
        direction: "inbound",
        messageId: "7",
        chatId: "-100555",
        senderId: "111",
        senderDisplayName: "111",
        text: "see this",
        attachments: [{ type: "document" }],
        timestamp: new Date(1_700_000_000_000),
        replyTo: { messageId: "5" },
        thread: { kind: "group" },
        raw,
      },
    ]);
    await talker.stop();
  });
});

describe("telegram_user Talker fault mapping", () => {
  it("maps a not-authorized session at start to CredentialRejected{ grant: 'session' }", async () => {
    const h = buildTalker();
    fakeState.startError = new TelegramUserSessionNotAuthorizedError();
    h.start();
    await flush();
    expect(h.faults[0]).toBeInstanceOf(CredentialRejected);
    expect((h.faults[0] as CredentialRejected).grant).toBe("session");
  });

  it("maps a 401 at start to CredentialRejected{ grant: 'session' }", async () => {
    const h = buildTalker();
    fakeState.startError = rpcError(401, "UNAUTHORIZED");
    h.start();
    await flush();
    expect(h.faults[0]).toBeInstanceOf(CredentialRejected);
    expect((h.faults[0] as CredentialRejected).grant).toBe("session");
  });

  it("maps an AUTH_KEY_UNREGISTERED RPC error to CredentialRejected", async () => {
    const h = buildTalker();
    fakeState.startError = rpcError(undefined, "AUTH_KEY_UNREGISTERED");
    h.start();
    await flush();
    expect(h.faults[0]).toBeInstanceOf(CredentialRejected);
    expect((h.faults[0] as CredentialRejected).grant).toBe("session");
  });

  it("maps a generic transport failure at start to Disconnected", async () => {
    const h = buildTalker();
    fakeState.startError = new Error("ECONNRESET");
    h.start();
    await flush();
    expect(h.faults[0]).toBeInstanceOf(Disconnected);
    expect(h.faults[0]).not.toBeInstanceOf(CredentialRejected);
  });

  it("throws CredentialRejected{ grant: 'session' } from send() on a session revocation", async () => {
    const h = buildTalker();
    h.start();
    fakeState.sendError = rpcError(undefined, "SESSION_REVOKED");
    const address = "999" as ChatId;
    await expect(h.talker.send(address, { text: "hi" })).rejects.toBeInstanceOf(CredentialRejected);
    await expect(h.talker.send(address, { text: "hi" })).rejects.toMatchObject({
      grant: "session",
    });
  });

  it("rethrows a non-auth send() failure unchanged (not a credential fault)", async () => {
    const h = buildTalker();
    h.start();
    fakeState.sendError = new Error("timeout");
    await expect(h.talker.send("999" as ChatId, { text: "hi" })).rejects.toThrow("timeout");
  });

  it("forwards the opaque conversation id to the adapter's send and returns its receipt", async () => {
    const h = buildTalker();
    h.start();
    await expect(h.talker.send("chat-42" as ChatId, { text: "hi" })).resolves.toEqual({
      chatId: "chat-42",
      messageId: "sent-1",
    });
    expect(fakeState.sent).toEqual([{ chatId: "chat-42", message: { text: "hi" } }]);
  });
});

describe("telegram_user in-epoch session probe", () => {
  it("reports a revoked session (auth failure) as CredentialRejected on the next probe", async () => {
    const clock = installTestClock();
    try {
      const h = buildTalker({ probeIntervalMs: 1000 });
      h.start();
      fakeState.probeError = rpcError(401, "UNAUTHORIZED");
      await clock.advance(1000); // one probe interval
      expect(h.faults[0]).toBeInstanceOf(CredentialRejected);
      expect((h.faults[0] as CredentialRejected).grant).toBe("session");
    } finally {
      clock.uninstall();
    }
  });

  it("reports a revoked session on every probe until it is stopped", async () => {
    const clock = installTestClock();
    try {
      const h = buildTalker({ probeIntervalMs: 1000 });
      h.start();
      fakeState.probeError = rpcError(401, "UNAUTHORIZED");
      await clock.advance(1000);
      await clock.advance(1000);
      expect(h.faults).toHaveLength(2);
      expect(fakeState.stopped).toBe(false);
    } finally {
      clock.uninstall();
    }
  });

  it("does NOT treat a network failure during a probe as a fault", async () => {
    const clock = installTestClock();
    try {
      const h = buildTalker({ probeIntervalMs: 1000 });
      h.start();
      fakeState.probeError = new Error("ECONNRESET");
      await clock.advance(3000); // three probe intervals, all network failures
      expect(fakeState.probeCalls).toBe(4);
      expect(h.faults).toHaveLength(0);
    } finally {
      clock.uninstall();
    }
  });

  it("stops probing once the epoch is stopped (the timer dies with the epoch)", async () => {
    const clock = installTestClock();
    try {
      const h = buildTalker({ probeIntervalMs: 1000 });
      h.start();
      await clock.advance(1000);
      const callsAfterOne = fakeState.probeCalls;
      expect(callsAfterOne).toBe(2);
      await h.talker.stop();
      await clock.advance(5000);
      expect(fakeState.probeCalls).toBe(callsAfterOne);
    } finally {
      clock.uninstall();
    }
  });

  it("never runs probes concurrently: a stalled client holds back the next one", async () => {
    const clock = installTestClock();
    try {
      const h = buildTalker({ probeIntervalMs: 1000 });
      h.start();
      // The client stalls: the first probe parks and outlives several intervals.
      let releaseProbe!: () => void;
      fakeState.probeGate = new Promise<void>((resolve) => {
        releaseProbe = resolve;
      });
      await clock.advance(1000); // the first probe after the start's parks
      expect(fakeState.probeCalls).toBe(2);
      await clock.advance(3000); // nothing stacks on the socket
      expect(fakeState.probeCalls).toBe(2);

      // The stalled probe settles; the next one comes an interval later.
      fakeState.probeGate = null;
      releaseProbe();
      await clock.advance(0);
      await clock.advance(1000);
      expect(fakeState.probeCalls).toBe(3);
    } finally {
      clock.uninstall();
    }
  });
});

// The probe wired through a REAL ConnectionRegistry over a drizzle ledger: the
// end-to-end grant-degradation behavior.
const PROFILE = telegramUserProfileFromSettings(SETTINGS) as ProfileRecord;

function makeRegistry(): ConnectionRegistry {
  const { db } = createTestDb();
  const registry = new ConnectionRegistry({ repository: new DrizzleConnectionsRepository(db) });
  registry.register(makeTelegramUserDescriptor({ probeIntervalMs: 1000 }), {
    messaging: telegramUserMessaging({ probeIntervalMs: 1000 }),
  });
  return registry;
}

describe("several telegram_user accounts", () => {
  it("adds another account beside the first, and renews the one that signs in again", async () => {
    const registry = makeRegistry();
    const signIn = (userId: string) =>
      registry.giveGrant(
        "telegram_user",
        undefined,
        "session",
        validCred() as Credential,
        { ...PROFILE, userId },
        { newConnection: true },
      );
    const own = await signIn("u-1");
    const work = await signIn("u-2");
    expect(work.id).not.toBe(own.id);
    expect((await signIn("u-1")).id).toBe(own.id);
    expect(registry.find("telegram_user").map(({ id }) => id)).toEqual([own.id, work.id]);

    await registry.remove(own.id);
    expect(work.isUnlocked("chat")).toBe(true);
    await registry.stopAll();
  });
});

describe("telegram_user probe → grant degradation (registry)", () => {
  it("degrades the session grant within one probe interval when the session is remotely terminated", async () => {
    const clock = installTestClock();
    try {
      const registry = makeRegistry();
      const conn = await registry.connect("telegram_user");
      await registry.giveGrant(
        conn.connectionKind,
        conn.id,
        "session",
        validCred() as Credential,
        PROFILE,
      );
      expect(conn.auth.grants().session).toBe("authorized");
      expect(conn.isUnlocked("chat")).toBe(true);

      // The account revokes the session server-side: the next probe sees it.
      fakeState.probeError = rpcError(undefined, "SESSION_REVOKED");
      await clock.advance(1000);

      // renewal is refused, so one probe fault degrades. The status
      // surface then reads needs-reconnect + reason off the ledger.
      expect(conn.auth.grants().session).toBe("degraded");
      expect(conn.isUnlocked("chat")).toBe(false);
      const grant = await registry.grantOf(conn.id);
      expect(grant?.state).toBe("degraded");
      // The status surface reads `degradedReason` off this — a non-empty reason
      // naming the credential rejection (the registry's renew-once-then-degrade
      // wording; a user session's renew can only be refused).
      expect(grant?.degraded?.reason).toContain("renewal refused");
      expect(grant?.degraded?.at).toBeInstanceOf(Date);
    } finally {
      clock.uninstall();
    }
  });

  it("drops a superseded epoch's probe fault: a re-login mid-probe keeps the fresh grant authorized", async () => {
    const clock = installTestClock();
    try {
      const registry = makeRegistry();
      const conn = await registry.connect("telegram_user");
      await registry.giveGrant(
        conn.connectionKind,
        conn.id,
        "session",
        validCred() as Credential,
        PROFILE,
      );

      // Park epoch A's probe in flight (it has read the live client but not yet
      // returned) so a re-login can land underneath it.
      let releaseProbe!: () => void;
      fakeState.probeGate = new Promise<void>((resolve) => {
        releaseProbe = resolve;
      });
      await clock.advance(1000); // epoch A's probe tick, now parked on the gate
      expect(fakeState.probeCalls).toBe(2);

      // A fresh login completes: a NEW session credential rebuilds the epoch.
      fakeState.probeGate = null; // epoch B probes resolve normally
      const cred2: Credential = {
        material: telegramUserMaterialFromSettings({
          ...SETTINGS,
          sessionString: "sess-fresh",
          connectedAt: "2026-02-02T00:00:00.000Z",
        }),
        expiresAt: "never",
      };
      await registry.giveGrant(conn.connectionKind, conn.id, "session", cred2, PROFILE);
      expect(conn.auth.grants().session).toBe("authorized");

      // Epoch A's parked probe now fails auth — but it reports through the dead
      // epoch's fault callback, so the registry drops it. No 1000ms is advanced,
      // so epoch B never probes.
      fakeState.probeError = rpcError(undefined, "SESSION_REVOKED");
      releaseProbe();
      await clock.advance(0);
      await clock.advance(0);

      expect(conn.auth.grants().session).toBe("authorized");
      expect(conn.isUnlocked("chat")).toBe(true);
    } finally {
      clock.uninstall();
    }
  });
});

describeMessagingAdapter("telegram_user", () => {
  let id = 0;
  return {
    descriptor: makeTelegramUserDescriptor(),
    messaging: telegramUserMessaging(),
    credential: validCred(),
    profile: { ...telegramUserProfileFromSettings(SETTINGS) },
    chatId: "dialog-1" as ChatId,
    heardIn: { chatId: "dialog-1", accountId: "111" },
    say: async (text) => {
      await rs.waitFor(() => expect(fakeState.inbound).not.toBeNull());
      if (fakeState.stopped) return;
      const message: Message = {
        id: `said-${++id}`,
        where: { chatId: "dialog-1" as ChatId, kind: "direct" },
        sender: { accountId: "111", name: "Alice" },
        content: { text, attachments: [] },
        receivedBy: "u-1",
        mentions: [],
        saidAt: new Date(),
        raw: {},
      };
      (fakeState.inbound as unknown as (message: Message) => void)(message);
    },
    sent: () =>
      fakeState.sent.map(({ chatId, message }) => ({ to: chatId, text: message.text ?? "" })),
    closed: () => fakeState.stopped,
  };
});

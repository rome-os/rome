// The WhatsApp descriptor over the real adapter and a fake socket: write-through
// to the capability's own state, fault mapping, starting and stopping.

import { accessOf } from "../../access.js";
import { promised } from "../../promised.js";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { channelMessageOf } from "../../../chats/connected-accounts/channel-message.js";
import { fakeKit, driven } from "../../test-fixtures.js";
import type { ChatId, ChannelMessage } from "@rome-os/app-runtime";
import type { AuthenticationState } from "@whiskeysockets/baileys";
import { Effect } from "effect";
import { createTestDb } from "../../../test/db.js";
import { CredentialRejected, Disconnected } from "../../errors.js";
import { DrizzleConnectionsRepository } from "../../repository-db.js";
import { ConnectionRegistry } from "../../registry.js";
import type { Message } from "../../messaging/message.js";
import type { Credential, RuntimeKit, SecretRecord } from "../../types.js";
import { createWhatsAppDescriptor, whatsappMessaging } from "./descriptor.js";
import { createWhatsAppAuthState } from "./auth-state.js";
import { WhatsAppUnavailable } from "./errors.js";
import type { OpenWhatsAppSocket } from "./socket.js";
import { fakeWhatsApp, noSync } from "./test-fakes.js";
import { type ReceiveFault } from "../../messaging/adapter.js";
import { sendTo } from "../../../test/fake-connections.js";
import { describeMessagingAdapter } from "../../../test/messaging-adapter-suite.js";

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// A fresh drizzle-backed ledger per test; opened DBs are closed after each test.
const openDbs: Array<() => void> = [];
afterEach(() => {
  while (openDbs.length) openDbs.pop()?.();
});
function makeLedger(): DrizzleConnectionsRepository {
  const { db, close } = createTestDb();
  openDbs.push(close);
  return new DrizzleConnectionsRepository(db);
}

const runtimeKit = (
  persist: (state: SecretRecord) => Promise<void> = async () => {},
  kept: SecretRecord | null = null,
): RuntimeKit =>
  fakeKit({
    privateState: {
      load: Effect.succeed(kept),
      save: (state) => promised(() => persist(state)),
    },
  }).kit;

/** Minimal session material: empty strings → createWhatsAppAuthState uses
 *  initAuthCreds()/{} (the descriptor asSessionMaterial default path). */
const sessionCred = (): Credential => ({
  material: { creds: "", keys: "" },
  expiresAt: "never",
});

/** A started Talker over a fake WhatsApp, or over `openSocket`, with the auth
 *  state its latest socket was opened over. */
function startTalker(kit = runtimeKit(), openSocket?: OpenWhatsAppSocket) {
  const { sockets, openSocket: open } = fakeWhatsApp();
  const auths: AuthenticationState[] = [];
  const talker = driven(
    whatsappMessaging({
      syncSinkOf: () => noSync,
      openSocket: (auth) => {
        auths.push(auth);
        return (openSocket ?? open)(auth);
      },
    }).createClient(sessionCred(), kit),
  );
  const delivered: Message[] = [];
  const faults: ReceiveFault[] = [];
  talker.start(
    (msg) => void delivered.push(msg),
    (err) => faults.push(err),
  );
  const socket = async () => {
    await rs.waitFor(() => expect(sockets.length).toBeGreaterThan(0));
    return { socket: sockets.at(-1)!, auth: auths.at(-1)! };
  };
  return { talker, delivered, faults, sockets, socket };
}

const closed = (statusCode: number) => ({
  connection: "close",
  lastDisconnect: { error: Object.assign(new Error("closed"), { output: { statusCode } }) },
});

describe("whatsapp descriptor shape", () => {
  it("setup-driven scheme: renew is fix", async () => {
    const scheme = accessOf(createWhatsAppDescriptor({ syncSinkOf: () => noSync }));
    await expect(
      Effect.runPromise(scheme.renewAccess(sessionCred(), undefined)),
    ).rejects.toBeInstanceOf(CredentialRejected);
  });

  it("feeds the store sink from the socket", async () => {
    const whatsapp = fakeWhatsApp();
    const upsertContacts = rs.fn(async () => {});
    const talker = driven(
      whatsappMessaging({
        syncSinkOf: () => ({ ...noSync, upsertContacts }),
        openSocket: whatsapp.openSocket,
      }).createClient(sessionCred(), runtimeKit()),
    );
    talker.start(
      () => {},
      () => {},
    );
    await rs.waitFor(() => expect(whatsapp.sockets).toHaveLength(1));
    whatsapp.sockets[0]!.emit("contacts.upsert", [{ id: "222@s.whatsapp.net", name: "Bob" }]);

    expect(upsertContacts).toHaveBeenCalledWith([
      expect.objectContaining({ jid: "222@s.whatsapp.net", name: "Bob" }),
    ]);
    await talker.stop();
  });

  it("syncs into the mirror of the account its grant reaches", async () => {
    const whatsapp = fakeWhatsApp({ id: "15550101000:7@s.whatsapp.net" });
    const syncSinkOf = rs.fn((_accountId: string) => noSync);
    const talker = driven(
      whatsappMessaging({
        syncSinkOf,
        openSocket: whatsapp.openSocket,
      }).createClient(sessionCred(), {
        ...runtimeKit(),
        account: { id: "granted@s.whatsapp.net", name: "+1" },
      }),
    );
    talker.start(
      () => {},
      () => {},
    );
    await rs.waitFor(() => expect(whatsapp.sockets).toHaveLength(1));
    whatsapp.sockets[0]!.emit("contacts.upsert", [{ id: "222@s.whatsapp.net", name: "Bob" }]);

    expect(syncSinkOf.mock.calls).toEqual([["granted@s.whatsapp.net"]]);
    await talker.stop();
  });

  it("has ended the socket once stop() resolves", async () => {
    const { talker, socket } = startTalker();
    const { socket: open } = await socket();
    await talker.stop();
    expect(open.ended).toBe(true);
  });

  it("opens no socket when stopped while it still loads its session", async () => {
    let load!: (kept: SecretRecord | null) => void;
    const kit = runtimeKit();
    const { talker, sockets, faults } = startTalker({
      ...kit,
      privateState: {
        ...kit.privateState,
        load: Effect.promise(
          () =>
            new Promise((resolve) => {
              load = resolve;
            }),
        ),
      },
    });
    const stopped = talker.stop();
    load(null);
    await stopped;
    await flush();
    expect(sockets).toHaveLength(0);
    expect(faults).toEqual([]);
  });
});

describe("whatsapp descriptor — the session as the capability's own state", () => {
  it("starts from the session it kept, not the one it was paired with", async () => {
    const kept = createWhatsAppAuthState(null, () => Effect.void);
    await kept.state.keys.set({ session: { "u@s.whatsapp.net": new Uint8Array([7]) } });
    const { talker, socket } = startTalker(runtimeKit(async () => {}, kept.serialize()));

    const { auth } = await socket();
    const found = await auth.keys.get("session", ["u@s.whatsapp.net"]);
    expect(found["u@s.whatsapp.net"]).toBeTruthy();
    await talker.stop();
  });

  it("persists the session material when Baileys changes a key or the credentials", async () => {
    const persist = rs.fn(async (_material: SecretRecord) => {});
    const { talker, socket } = startTalker(runtimeKit(persist));

    const { auth, socket: open } = await socket();
    await auth.keys.set({ session: { "u@s.whatsapp.net": new Uint8Array([1, 2]) } });
    expect(persist).toHaveBeenCalledTimes(1);
    const [material] = persist.mock.calls[0];
    expect(
      JSON.parse((material as { keys: string }).keys).session["u@s.whatsapp.net"],
    ).toBeTruthy();

    open.emit("creds.update", {});
    await rs.waitFor(() => expect(persist).toHaveBeenCalledTimes(2));
    await talker.stop();
  });

  it("saves the final rotation on stop (no loss)", async () => {
    const persist = rs.fn(async (_material: SecretRecord) => {});
    const { talker, socket } = startTalker(runtimeKit(persist));
    const { auth } = await socket();
    // A rotation lands, then stop() runs before it is saved on its own.
    void auth.keys.set({ session: { last: new Uint8Array([9]) } });
    await talker.stop();
    expect(persist).toHaveBeenCalledTimes(1);
    expect(JSON.parse(persist.mock.calls[0]![0].keys).session.last).toBeTruthy();
  });

  it.each([
    "lands",
    "fails",
  ])("waits on stop for a key that changes during a save that %s", async (outcome) => {
    const writes: Array<{ keys: string; land: () => void; fail: () => void }> = [];
    const { talker, socket } = startTalker(
      runtimeKit(
        (material) =>
          new Promise<void>((resolve, reject) => {
            const { keys } = material as { keys: string };
            writes.push({ keys, land: resolve, fail: () => reject(new Error("disk full")) });
          }),
      ),
    );
    const { auth } = await socket();
    const first = Promise.resolve(auth.keys.set({ session: { first: new Uint8Array([1]) } }));
    first.catch(() => {});
    let stopped = false;
    const stopping = Promise.resolve(talker.stop()).then(() => {
      stopped = true;
    });
    await rs.waitFor(() => expect(writes).toHaveLength(1));
    void auth.keys.set({ session: { last: new Uint8Array([2]) } });
    if (outcome === "lands") writes[0]!.land();
    else writes[0]!.fail();
    await rs.waitFor(() => expect(writes).toHaveLength(2));
    await flush();
    expect(stopped).toBe(false);
    expect(JSON.parse(writes[1]!.keys).session.last).toBeTruthy();

    writes[1]!.land();
    await stopping;
    expect(writes).toHaveLength(2);
  });
});

describe("whatsapp Talker fault mapping", () => {
  it("maps an unlinked device to CredentialRejected{ grant: 'session' }", async () => {
    const { faults, socket } = startTalker();
    (await socket()).socket.emit("connection.update", closed(401));
    await rs.waitFor(() => expect(faults).toHaveLength(1));
    expect(faults[0]).toBeInstanceOf(CredentialRejected);
    expect((faults[0] as CredentialRejected).grant).toBe("session");
  });

  it("can be stopped from its own fault, as the registry does", async () => {
    const whatsapp = fakeWhatsApp();
    const talker = driven(
      whatsappMessaging({
        syncSinkOf: () => noSync,
        openSocket: whatsapp.openSocket,
      }).createClient(sessionCred(), runtimeKit()),
    );
    const stopped = new Promise<void>((resolve) => {
      talker.start(
        () => {},
        () => resolve(talker.stop()),
      );
    });
    await rs.waitFor(() => expect(whatsapp.sockets).toHaveLength(1));
    whatsapp.sockets[0]!.emit("connection.update", closed(401));
    await expect(stopped).resolves.toBeUndefined();
  });

  it("maps a socket that cannot be opened to Disconnected (not a credential fault)", async () => {
    const { faults } = startTalker(runtimeKit(), () =>
      Effect.fail(new WhatsAppUnavailable({ message: "socket build failed", cause: null })),
    );
    await rs.waitFor(() => expect(faults).toHaveLength(1));
    expect(faults[0]).toBeInstanceOf(Disconnected);
    expect(faults[0]).not.toBeInstanceOf(CredentialRejected);
  });

  it("reports a reconnect that cannot open its socket, so the registry retries", async () => {
    rs.useFakeTimers();
    try {
      const whatsapp = fakeWhatsApp();
      const { faults } = startTalker(runtimeKit(), (auth) =>
        whatsapp.sockets.length === 0
          ? whatsapp.openSocket(auth)
          : Effect.fail(new WhatsAppUnavailable({ message: "socket build failed", cause: null })),
      );
      await rs.advanceTimersByTimeAsync(0);
      whatsapp.sockets[0]!.emit("connection.update", closed(500));
      await rs.advanceTimersByTimeAsync(999);
      expect(faults).toEqual([]);
      await rs.advanceTimersByTimeAsync(1);
      expect(faults).toHaveLength(1);
      expect(faults[0]).toBeInstanceOf(Disconnected);
    } finally {
      rs.useRealTimers();
    }
  });

  it("reports no fault when it is stopped", async () => {
    const { talker, faults, socket } = startTalker();
    await socket();
    await talker.stop();
    expect(faults).toEqual([]);
  });
});

describe("whatsapp descriptor over a real registry", () => {
  function setup() {
    const whatsapp = fakeWhatsApp({ id: "1234567890@s.whatsapp.net" });
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    registry.register(
      createWhatsAppDescriptor({ syncSinkOf: () => noSync, openSocket: whatsapp.openSocket }),
      {
        messaging: whatsappMessaging({ syncSinkOf: () => noSync, openSocket: whatsapp.openSocket }),
      },
    );
    return { registry, sockets: whatsapp.sockets };
  }

  it("reports needs-auth before the session grant is granted", async () => {
    const { registry } = setup();
    const conn = await registry.connect("whatsapp");
    expect(conn.status().chat).toEqual({ state: "needs-auth", missingGrants: ["session"] });
    expect(conn.isUnlocked("chat")).toBe(false);
  });

  it("unlocks talk once the session is imported and round-trips send()", async () => {
    const { registry, sockets } = setup();
    const conn = await registry.connect("whatsapp");
    await registry.giveGrant(conn.connectionKind, conn.id, "session", sessionCred());

    expect(conn.status().chat).toEqual({ state: "unlocked" });
    await rs.waitFor(() => expect(sockets).toHaveLength(1));
    // A send addresses the conversation (the chat JID), and
    // its receipt is the Talk's as it is.
    const receipt = await sendTo(conn, "120@g.us" as ChatId, { text: "hi" });
    expect(sockets[0]!.sent).toEqual([{ jid: "120@g.us", content: { text: "hi" } }]);
    expect(receipt).toStrictEqual({ chatId: "120@g.us", messageId: "sent-1" });
  });
});

describe("whatsapp inbound delivery", () => {
  it("delivers the transport's message as apps receive it, field for field", async () => {
    const { talker, delivered, socket } = startTalker();
    const { socket: open } = await socket();

    // A group message from a device-suffixed participant carrying a document,
    // so the sender is canonicalized and an attachment is extracted.
    const waMsg = {
      key: {
        remoteJid: "120363000000@g.us",
        id: "wa-7",
        fromMe: false,
        participant: "15550001111:3@s.whatsapp.net",
      },
      pushName: "Alice",
      messageTimestamp: 1700000000,
      message: {
        documentMessage: {
          mimetype: "application/pdf",
          fileName: "a.pdf",
          caption: "see this",
        },
      },
    };
    open.emit("messages.upsert", { messages: [waMsg] });

    expect(delivered.map((msg) => channelMessageOf(msg, "whatsapp"))).toStrictEqual([
      {
        channel: "whatsapp",
        direction: "inbound",
        messageId: "wa-7",
        chatId: "120363000000@g.us",
        senderId: "15550001111@s.whatsapp.net",
        senderDisplayName: "Alice",
        text: "see this",
        attachments: [
          {
            type: "document",
            mimeType: "application/pdf",
            fileName: "a.pdf",
            caption: "see this",
          },
        ],
        timestamp: new Date(1700000000 * 1000),
        thread: { kind: "group" },
        raw: waMsg,
      },
    ]);
    await talker.stop();
  });

  it("materialize keeps the attachments unsaved when the message carries no raw", async () => {
    const { talker } = startTalker();
    const message = {
      channel: "whatsapp",
      direction: "inbound",
      messageId: "wa-8",
      chatId: "15550001111@s.whatsapp.net" as ChatId,
      senderId: "15550001111@s.whatsapp.net",
      text: "",
      attachments: [{ type: "image", mimeType: "image/jpeg" }],
      timestamp: new Date(),
    } satisfies ChannelMessage;

    await expect(talker.attachments?.save(message)).resolves.toBe(message.attachments);
    await talker.stop();
  });
});

describeMessagingAdapter("whatsapp", () => {
  const { openSocket, sockets } = fakeWhatsApp({ id: "15550002222:1@s.whatsapp.net" });
  let id = 0;
  return {
    descriptor: createWhatsAppDescriptor({ syncSinkOf: () => noSync, openSocket }),
    messaging: whatsappMessaging({ syncSinkOf: () => noSync, openSocket }),
    credential: sessionCred(),
    profile: { jid: "15550002222@s.whatsapp.net" },
    chatId: "15550001111@s.whatsapp.net" as ChatId,
    heardIn: { chatId: "15550001111@s.whatsapp.net", accountId: "15550001111@s.whatsapp.net" },
    say: async (text) => {
      await rs.waitFor(() => expect(sockets.length).toBeGreaterThan(0));
      sockets.at(-1)!.emit("messages.upsert", {
        messages: [
          {
            key: { remoteJid: "15550001111@s.whatsapp.net", id: `said-${++id}`, fromMe: false },
            pushName: "Alice",
            messageTimestamp: 1700000000,
            message: { conversation: text },
          },
        ],
      });
    },
    sent: () =>
      sockets.flatMap(({ sent }) =>
        sent.map(({ jid, content }) => ({ to: jid, text: String(content.text) })),
      ),
    closed: () => sockets.every(({ ended }) => ended),
  };
});

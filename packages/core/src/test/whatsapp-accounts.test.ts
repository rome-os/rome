// Two WhatsApp numbers in one Rome: real connections, setup and store over a
// fake WhatsApp.

import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { guardianSeatCreated, memberContext } from "../access/application/members.js";
import { ownAccountConnected } from "../access/application/own-account-connect.js";
import type { ChannelMessage } from "@rome-os/app-runtime";
import { executeSendMessage } from "../../../../rome_apps/system/src/actions/send-message/index.js";
import { appAccess } from "../apps/app-access-port.js";
import { connectionPorts } from "../chats/connected-accounts/connection-ports.js";
import { saidByOwnOtherAccount } from "../chats/connected-accounts/own-accounts-talking.js";
import { whatsAppMessages } from "../chats/history/whatsapp-messages.js";
import {
  createWhatsAppDescriptor,
  whatsappMessaging,
} from "../connections/kinds/whatsapp/descriptor.js";
import { fakeWhatsApp } from "../connections/kinds/whatsapp/test-fakes.js";
import { ConnectionRegistry } from "../connections/registry.js";
import { DrizzleConnectionsRepository } from "../connections/repository-db.js";
import { SetupManager } from "../connections/setup/manager.js";
import { ChannelRecordsRepository } from "../db/repositories/channel-records.js";
import { WhatsAppStoreRepository } from "../db/repositories/whatsapp-store.js";
import { guardianAuth } from "../db/schema.js";
import { createIdentity } from "../identity/identity.js";
import { entrance } from "../participation/entrance.js";
import { accountEntryPort } from "../wiring/entry.js";
import { createTestDb, type TestDb } from "./db.js";
import { portsOver } from "./fake-connections.js";

const WORK = "15550001";
const HOME = "15550002";
/** Someone both numbers write with. */
const ADA = "15559999@s.whatsapp.net";
const GROUP = "120363000000000001@g.us";

describe("two WhatsApp numbers", () => {
  let testDb: TestDb;
  let registry: ConnectionRegistry;
  afterEach(async () => {
    await registry.stopAll();
    testDb.close();
  });

  function setUp() {
    testDb = createTestDb();
    const { db } = testDb;
    const whatsapp = fakeWhatsApp();
    const store = new WhatsAppStoreRepository(db);
    const channels = new ChannelRecordsRepository(db, () => null);
    registry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(db),
      onEvent: (tx, { kind, connection, ...event }) => {
        if (kind === "connected" && "account" in event) {
          channels.claim(tx, { ...connection, account: event.reaches }, connection.createdAt);
        }
        if (kind === "disconnected") channels.vacate(tx, connection.id);
      },
    });
    registry.register(
      createWhatsAppDescriptor({
        syncSinkOf: (accountId) => store.mirrorOf(accountId),
        openSocket: whatsapp.openSocket,
        makeQrDataUrl: async (content) => content,
      }),
      {
        messaging: whatsappMessaging({
          syncSinkOf: (accountId) => store.mirrorOf(accountId),
          openSocket: whatsapp.openSocket,
          makeQrDataUrl: async (content) => content,
        }),
      },
    );
    const manager = new SetupManager({ registry });

    /** The socket opened last, once there are `count`. */
    const socketOf = (count: number) =>
      rs.waitFor(() => {
        const live = whatsapp.sockets.filter((socket) => !socket.ended);
        if (whatsapp.sockets.length !== count) throw new Error("no new socket yet");
        return live.at(-1)!;
      });
    /** Scans the code with the phone of `number`; answers the connection and
     *  its running link. */
    const scan = async (number: string, connectionId?: string) => {
      const opened = whatsapp.sockets.length;
      const { cid } = await manager.start({ connectionKind: "whatsapp", connectionId }, "session");
      const pairing = await socketOf(opened + 1);
      pairing.user = { id: `${number}:7@s.whatsapp.net` };
      pairing.emit("connection.update", { connection: "open" });
      const state = await rs.waitFor(() => {
        const now = manager.state(cid);
        if (now?.status !== "done") throw new Error(`setup is ${now?.status}`);
        return now;
      });
      const link = await socketOf(opened + 2);
      link.user = { id: `${number}:7@s.whatsapp.net` };
      link.emit("connection.update", { connection: "open" });
      return { id: state.grant.connectionId!, link };
    };
    const history = async (connectionId: string) =>
      (
        await whatsAppMessages(db, channels.idOf(connectionId)!).query({ chatId: ADA as never })
      ).map(({ text }) => text);
    return { scan, history, channels };
  }

  const says = (link: { emit(event: string, payload: unknown): void }, id: string, text: string) =>
    link.emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: { id, remoteJid: ADA, fromMe: false },
          message: { conversation: text },
          messageTimestamp: 1_790_000_000,
        },
      ],
    });

  it("keeps a chat with the same person for each", async () => {
    const { scan, history, channels } = setUp();
    const work = await scan(WORK);
    says(work.link, "m1", "to work");
    const home = await scan(HOME);
    says(home.link, "m2", "to home");

    await rs.waitFor(async () => expect(await history(home.id)).toEqual(["to home"]));
    expect(await history(work.id)).toEqual(["to work"]);
    expect(work.link.ended).toBe(false);
    expect(channels.idOf(work.id)).toBe("whatsapp");
  });

  it("adds a number that a reconnect of another one scans", async () => {
    const { scan, history } = setUp();
    const work = await scan(WORK);
    says(work.link, "m1", "to work");
    const home = await scan(HOME, work.id);

    expect(home.id).not.toBe(work.id);
    expect(work.link.ended).toBe(false);
    await rs.waitFor(async () => expect(await history(work.id)).toEqual(["to work"]));
    expect(await history(home.id)).toEqual([]);
  });

  it("gives a number its messages back when it connects again", async () => {
    const { scan, history } = setUp();
    const work = await scan(WORK);
    says(work.link, "m1", "to work");
    await rs.waitFor(async () => expect(await history(work.id)).toEqual(["to work"]));
    await scan(HOME);
    await registry.disconnect(work.id);

    const again = await scan(WORK);
    expect(await history(again.id)).toEqual(["to work"]);
  });

  it("keeps what the first sends the guardian where it went when the second connects", async () => {
    const { scan, channels } = setUp();
    const { db } = testDb;
    db.insert(guardianAuth)
      .values({ id: "seat", userId: "owner", passwordHash: "", createdAt: new Date() })
      .run();
    const guardian = await guardianSeatCreated(memberContext(db), { accounts: [] });
    const connect = async (number: string) => {
      const connection = await scan(number);
      const account = { platform: "whatsapp", accountId: `${number}@s.whatsapp.net` };
      db.transaction(await ownAccountConnected().prepare(account));
      return connection;
    };
    const work = await connect(WORK);
    const sentTo = async () => {
      const send = rs.fn(async (_message: { sessionId: string }) => ({}) as never);
      const list = async () =>
        channels.all().flatMap(({ id, platform, platformAccountId, connectionId }) => {
          const account = { platform, id: platformAccountId! };
          return connectionId ? [{ name: id, platform, account, sendable: true }] : [];
        });
      await executeSendMessage(
        { list } as never,
        { channel: channels.idOf(work.id)!, to: "guardian", text: "Good morning" },
        {
          access: appAccess(db),
          chats: {
            ensureChannelChat: async ({ threadId }: { threadId: string }) => ({ id: threadId }),
            send,
          } as never,
        },
      );
      return send.mock.calls[0]?.[0].sessionId;
    };

    // HOME is theirs already, as a number linked to them in an older build is.
    const home = { platform: "whatsapp", accountId: `${HOME}@s.whatsapp.net` };
    await createIdentity(db).addAccount(guardian.id, home);
    expect(await sentTo()).toBe(home.accountId);
    await connect(HOME);
    expect(await sentTo()).toBe(home.accountId);
    // A number that is theirs only because Rome holds it changes nothing either.
    await connect("15550003");
    expect(await sentTo()).toBe(home.accountId);
  });

  // Both are the guardian's, so the agents of the two would answer each other. WhatsApp
  // names a sender by phone number or by a private `@lid` address.
  it.each([
    { from: `${HOME}@s.whatsapp.net`, group: undefined, own: true, entry: "entered" },
    { from: `${HOME}:7@s.whatsapp.net`, group: GROUP, own: true, entry: "entered" },
    { from: "77770002@lid", group: undefined, own: false, entry: "unknown" },
    { from: "77770002:7@lid", group: GROUP, own: false, entry: "unknown" },
  ])("wakes no agent of one with a message from the other as $from", async (said) => {
    const { scan, channels } = setUp();
    const { db } = testDb;
    db.insert(guardianAuth)
      .values({ id: "seat", userId: "owner", passwordHash: "", createdAt: new Date() })
      .run();
    await guardianSeatCreated(memberContext(db), { accounts: [] });
    const work = await scan(WORK);
    const home = await scan(HOME);
    for (const number of [WORK, HOME]) {
      const account = { platform: "whatsapp", accountId: `${number}@s.whatsapp.net` };
      db.transaction(await ownAccountConnected().prepare(account));
    }
    const heard: Pick<ChannelMessage, "channel" | "senderId">[] = [];
    connectionPorts(
      portsOver(registry, (connection) => channels.idOf(connection.id)),
      "whatsapp",
      channels.idOf(work.id)!,
    )!.inbound!.subscribe(async ({ message }) => void heard.push(message));

    work.link.emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: {
            id: "m1",
            remoteJid: said.group ?? said.from,
            participant: said.group && said.from,
            fromMe: false,
          },
          message: { conversation: "hi" },
          messageTimestamp: 1_790_000_000,
        },
      ],
    });
    const message = await rs.waitFor(() => {
      if (!heard[0]) throw new Error("not heard yet");
      return heard[0];
    });

    expect(saidByOwnOtherAccount(channels, () => false, message)).toBe(said.own);
    const door = entrance(accountEntryPort({ db }));
    const entry = await door.message({ platform: "whatsapp", id: message.senderId });
    expect(entry.kind).toBe(said.entry);
    await registry.disconnect(home.id);
    expect(saidByOwnOtherAccount(channels, () => false, message)).toBe(false);
  });
});

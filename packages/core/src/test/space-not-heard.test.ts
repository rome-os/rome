// A space where Rome does not listen, across the whole path: the Discord app
// connection names the space, Messaging says whether Rome listens there, and
// admission leaves the message out. Built in test/ because it crosses
// Connections and Chats.

import { createHmac } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "@rstest/core";
import { Effect } from "effect";
import { heardUnlessSwitchedOff } from "../chat-settings/switched-off.js";
import { connectionPorts } from "../chats/connected-accounts/connection-ports.js";
import {
  DISCORD_DEPOSIT_HEADER,
  DISCORD_SIGNATURE_HEADER,
} from "../connections/kinds/discord-app/adapter.js";
import {
  createDiscordAppDescriptor,
  discordAppMessaging,
  DISCORD_APP_KIND,
} from "../connections/kinds/discord-app/descriptor.js";
import type { DiscordAppCloud } from "../connections/kinds/discord-app/worker.js";
import { kindReceiver } from "../connections/mailbox.js";
import { ConnectionRegistry } from "../connections/registry.js";
import { DrizzleConnectionsRepository } from "../connections/repository-db.js";
import { createTestDb, type TestDb } from "./db.js";
import { messagingOver, portsOver } from "./fake-connections.js";

const KEY = "deposit-key";
const BOT = "111";
const LAB = "555";
const HIKES = "666";

let testDb: TestDb;
beforeEach(() => {
  testDb = createTestDb();
});
afterEach(() => testDb.close());

/** Rome with its Discord app connected, as after a start on the test's database. */
async function rome() {
  const registry = new ConnectionRegistry({
    repository: new DrizzleConnectionsRepository(testDb.db),
  });
  registry.register(
    createDiscordAppDescriptor({
      cloud: {
        bindings: () => Effect.succeed({ servers: [], users: [] }),
        servers: () => Effect.succeed([]),
      } as unknown as DiscordAppCloud,
      depositUrl: async () => null,
      nameOf: async () => undefined,
    }),
    {
      savedAs: "discord_app",
      messaging: discordAppMessaging({
        cloud: {
          bindings: () => Effect.succeed({ servers: [], users: [] }),
          servers: () => Effect.succeed([]),
        } as unknown as DiscordAppCloud,
        depositUrl: async () => null,
        nameOf: async () => undefined,
      }),
    },
  );
  await registry.load();
  const messaging = messagingOver(registry, () => ({ platform: "discord", id: BOT }), testDb.db);
  const heardInChat = heardUnlessSwitchedOff({
    settings: {
      get: async () => {
        throw new Error("no chat has a setting");
      },
    },
    rulesOf: (kind) => registry.messagingOf(kind)?.chatRules,
  });
  const ports = connectionPorts(
    { ...portsOver(registry, undefined, undefined, messaging), admit: heardInChat },
    DISCORD_APP_KIND,
  )!;
  const heard: string[] = [];
  ports.inbound!.subscribe(async (event) => void heard.push(event.message.text));
  if (registry.find(DISCORD_APP_KIND).length === 0) {
    const connection = await registry.connect(DISCORD_APP_KIND);
    await registry.giveGrant(DISCORD_APP_KIND, connection.id, {
      credential: {
        material: { depositKey: KEY, botId: BOT, botUsername: "Rome" },
        expiresAt: "never",
      },
    });
  }
  let id = 1000;
  return {
    heard,
    /** Says `content` in a server, or directly to the bot. */
    say: (content: string, serverId?: string) => {
      const body = new TextEncoder().encode(
        JSON.stringify({
          id: String(++id),
          channelId: serverId ? `${serverId}1` : "999",
          serverName: "",
          channelName: "general",
          sender: { id: "222", username: "ray" },
          content,
          ts: "2026-12-20T10:00:00.000Z",
          ...(serverId ? { serverId } : {}),
        }),
      );
      return kindReceiver(registry, DISCORD_APP_KIND).receive({
        headers: {
          [DISCORD_DEPOSIT_HEADER]: "1",
          [DISCORD_SIGNATURE_HEADER]: createHmac("sha256", KEY).update(body).digest("hex"),
        },
        body,
      });
    },
    listen: (space: string, listening: boolean) =>
      Effect.runPromise(
        messaging.setListening({ account: { platform: "discord", id: BOT }, id: space }, listening),
      ),
    stop: () => registry.stopAll(),
  };
}

it("leaves out what is said in a server turned off, takes it from Discord, and hears the others", async () => {
  const { heard, say, listen, stop } = await rome();
  await listen(LAB, false);
  expect(await say("in lab", LAB)).toBe("taken");
  expect(await say("in hikes", HIKES)).toBe("taken");
  expect(await say("directly")).toBe("taken");
  expect(heard).toEqual(["in hikes", "directly"]);

  await listen("direct", false);
  await say("directly again");
  await say("in hikes again", HIKES);
  expect(heard).toEqual(["in hikes", "directly", "in hikes again"]);
  await stop();
});

it("still hears a stop where it is turned off", async () => {
  const { heard, say, listen, stop } = await rome();
  await listen(LAB, false);
  await say(`<@${BOT}> /stop`, LAB);
  expect(heard).toEqual(["/stop"]);
  await stop();
});

it("stays off after a restart, and once turned on hears new messages only", async () => {
  const before = await rome();
  await before.listen(LAB, false);
  await before.stop();

  const after = await rome();
  await after.say("while off", LAB);
  await after.listen(LAB, true);
  await after.say("once on", LAB);
  expect(after.heard).toEqual(["once on"]);
  await after.stop();
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { checkMessagingOnlyWay } from "./messaging-only-way.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "messaging-only-way-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

describe("the way to a chat app's client", () => {
  it.each([
    "connection.useMessagingClient((client) => client.send(chatId, message));",
    "registry.receiveAll(hear);",
    "registry.messagingOf(kind)!.createClient(credential, kit).send(chatId, message);",
    "registry.messagingOf(kindOf(connection))!.createClient(credential, kit);",
    "telegramMessaging().createClient(credential, kit);",
    'import type { AnyMessagingClient } from "../connections/messaging/adapter.js";',
  ])("refuses %s outside Messaging", (text) => {
    write("chats/send.ts", `\n${text}`);
    expect(checkMessagingOnlyWay(root)).toEqual([
      expect.stringMatching(/^chats\/send\.ts:2 uses /),
    ]);
  });

  it("allows it where the registry's accounts are handed to Messaging, and in tests", () => {
    const text = "connection.useMessagingClient(call);";
    write("connections/held-messaging.ts", text);
    write("chats/send.test.ts", text);
    write("test/helpers.ts", text);
    expect(checkMessagingOnlyWay(root)).toEqual([]);
  });
});

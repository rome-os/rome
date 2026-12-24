import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { checkMessagingApps } from "./messaging-apps.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "messaging-apps-"));
  for (const kind of ["agents", "line", "slack-app", "telegram-user"])
    write(`kinds/${kind}/client.ts`, `export const kind = "${kind}";`);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

describe("chat apps named in Messaging", () => {
  it.each([
    'export const f = (platform: string) => platform === "telegram";',
    "export const isSlackApp = true;",
    "// Telegram shows this for five seconds.",
    'export const f = (platform: string) => platform === "line";',
    "// As LINE does.",
  ])("refuses %s", (text) => {
    write("messaging/deep/file.ts", `\n${text}`);
    expect(checkMessagingApps(root)).toEqual([
      expect.stringMatching(/^connections\/messaging\/deep\/file\.ts:2 names a chat app/),
    ]);
  });

  it("allows tests, Rome's agents, and the word line", () => {
    write("messaging/file.ts", "// One line of what the agents say.");
    write("messaging/file.test.ts", 'const platform = "telegram";');
    expect(checkMessagingApps(root)).toEqual([]);
  });
});

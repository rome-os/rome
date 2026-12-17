import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { memberContext } from "../access/application/members.js";
import { entrance } from "../participation/entrance.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { accountEntryPort } from "./entry.js";

const TRUSTED = "installation-trusted";
const TAO = { platform: "discord", id: "D9", installation: TRUSTED };

describe("the entry Participation asks, from Access's answer", () => {
  let testDb: TestDb;
  beforeEach(async () => {
    testDb = createTestDb();
    await memberContext(testDb.db).access.trust(TRUSTED);
  });
  afterEach(() => testDb.close());

  it("lets a community account in as itself, so its message, command and press run as it", async () => {
    const door = entrance(accountEntryPort({ db: testDb.db }));
    const tao = {
      kind: "community",
      account: { platform: "discord", id: "D9" },
      installationId: TRUSTED,
      role: "member",
    };
    expect(await door.message(TAO)).toEqual({ kind: "entered", person: tao });
    const ranBy: unknown[] = [];
    const commands = door.commands("discord", {
      ran: async (_command: { sender: { accountId: string; installation?: string } }, by) => {
        ranBy.push(by);
        return "Stopped.";
      },
      suggest: async () => [],
    });
    expect(await commands.ran({ sender: { accountId: "D9", installation: TRUSTED } })).toBe(
      "Stopped.",
    );
    const pressedBy: unknown[] = [];
    expect(await door.press(TAO, async (by) => void pressedBy.push(by))).toBe(true);
    expect(ranBy).toEqual([tao]);
    expect(pressedBy).toEqual([tao]);
  });
});

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";

rs.mock("./logger", () => ({
  createLogger: () => ({ error: rs.fn(), info: rs.fn(), warn: rs.fn() }),
}));

import { removeLegacyComputerUse } from "./computer-use-legacy";
import { COMPUTER_USE_REQUESTED_KEY } from "./computer-use-settings";

let home: string;
const values = new Map<string, string>();
const settings = {
  read: (key: string) => values.get(key) ?? null,
  write: (key: string, value: string) => {
    values.set(key, value);
  },
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "rome-cu-legacy-"));
  values.clear();
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function legacyInstall(optedIn: boolean) {
  const directory = join(home, ".rome-computer-use");
  await mkdir(join(directory, "Rome Computer Use.app", "Contents"), { recursive: true });
  await writeFile(join(directory, "opt-in.json"), JSON.stringify({ version: 1, optedIn }));
  await mkdir(join(home, "Library", "LaunchAgents"), { recursive: true });
  const plist = join(home, "Library", "LaunchAgents", "com.rome.computer-use.helper.plist");
  await writeFile(plist, "<plist/>");
  return { directory, plist };
}

it("removes the earlier helper, keeps the person's choice, and resets the old grants first", async () => {
  const { directory, plist } = await legacyInstall(true);
  const runTool = rs.fn(async (_file: string, _args: string[]) => undefined);
  await removeLegacyComputerUse({ home, settings, uid: 501, runTool });
  expect(values.get(COMPUTER_USE_REQUESTED_KEY)).toBe("true");
  expect(runTool.mock.calls.map(([file, args]) => [file, ...args])).toEqual([
    ["/bin/launchctl", "bootout", "gui/501/com.rome.computer-use.helper"],
    ["/usr/bin/tccutil", "reset", "All", "com.rome.computer-use"],
    [expect.stringContaining("lsregister"), "-u", join(directory, "Rome Computer Use.app")],
  ]);
  expect(existsSync(directory)).toBe(false);
  expect(existsSync(plist)).toBe(false);
});

it("leaves the choice unset for a person who never set the earlier helper up, and goes on past failures", async () => {
  const { directory } = await legacyInstall(false);
  const runTool = rs.fn(async () => {
    throw new Error("nothing to undo");
  });
  await removeLegacyComputerUse({ home, settings, uid: 501, runTool });
  expect(values.has(COMPUTER_USE_REQUESTED_KEY)).toBe(false);
  expect(runTool).toHaveBeenCalledTimes(3);
  expect(existsSync(directory)).toBe(false);
});

it("does nothing on a Mac that never had the earlier helper", async () => {
  const runTool = rs.fn(async () => undefined);
  await removeLegacyComputerUse({ home, settings, uid: 501, runTool });
  expect(runTool).not.toHaveBeenCalled();
});

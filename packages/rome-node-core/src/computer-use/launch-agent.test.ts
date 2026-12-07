import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import { installLaunchAgent, launchAgentPlist } from "./launch-agent.js";
import { launchAgentPath } from "./paths.js";
import type { RunTool } from "./staging.js";

let home: string;
const service = () => `gui/${process.getuid!()}/com.rome.computer-use.helper`;

beforeEach(async () => {
  home = await fs.mkdtemp(join(tmpdir(), "rome-cu-agent-"));
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

function launchctl(loaded: boolean) {
  return rs.fn<RunTool>(async (_tool, args) => {
    if (args[0] === "print" && !loaded) throw new Error("not loaded");
    return { stdout: "", stderr: "" };
  });
}

it("writes the agent and bootstraps it when it is not loaded", async () => {
  const execFile = launchctl(false);
  await expect(installLaunchAgent({ homeDir: home, restart: false, execFile })).resolves.toBe(true);
  const plist = await fs.readFile(launchAgentPath(home), "utf8");
  expect(plist).toBe(launchAgentPlist(home));
  for (const key of ["RunAtLoad", "KeepAlive", "ProcessType", "LimitLoadToSessionType"])
    expect(plist).toContain(`<key>${key}</key>`);
  expect(plist).toContain("<string>--agent</string>");
  expect(execFile.mock.calls.map(([, args]) => args)).toEqual([
    ["print", service()],
    ["bootstrap", `gui/${process.getuid!()}`, launchAgentPath(home)],
  ]);
});

it("reloads a loaded agent whose plist changed", async () => {
  await fs.mkdir(join(home, "Library/LaunchAgents"), { recursive: true });
  await fs.writeFile(launchAgentPath(home), "old");
  const execFile = launchctl(true);
  await installLaunchAgent({ homeDir: home, restart: false, execFile });
  expect(execFile.mock.calls.map(([, args]) => args[0])).toEqual(["print", "bootout", "bootstrap"]);
});

it("restarts a loaded agent only when the helper was replaced", async () => {
  await installLaunchAgent({ homeDir: home, restart: false, execFile: launchctl(false) });
  for (const restart of [false, true]) {
    const execFile = launchctl(true);
    await expect(installLaunchAgent({ homeDir: home, restart, execFile })).resolves.toBe(false);
    expect(execFile.mock.calls.at(-1)![1]).toEqual(
      restart ? ["kickstart", "-k", service()] : ["kickstart", service()],
    );
  }
});

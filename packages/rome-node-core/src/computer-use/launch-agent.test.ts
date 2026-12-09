import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import {
  HELPER_LABEL,
  helperSocketPath,
  launchAgentPath,
  launchAgentPlist,
  type RunTool,
  startHelperAgent,
} from "./launch-agent.js";

import { stagedHelperPath, withHelperLock } from "./shared-helper.js";

const uid = 501;
const domain = `gui/${uid}`;
const service = `${domain}/${HELPER_LABEL}`;

let appPath: string;
let home: string;

beforeEach(async () => {
  home = await fs.mkdtemp(join(tmpdir(), "rome-cu-agent-"));
  appPath = stagedHelperPath(home);
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

type Agent = "unloaded" | "idle" | "running";

/** A fake launchctl. Nothing here reaches the real GUI domain. */
function launchctl(initial: Agent, { bootstrapFails = false, raceWinner = false } = {}) {
  let state = initial;
  const run = rs.fn<RunTool>(async (tool, args) => {
    expect(tool).toBe("/bin/launchctl");
    switch (args[0]) {
      case "print":
        if (state === "unloaded") throw new Error(`Could not find service "${HELPER_LABEL}"`);
        return {
          stdout:
            state === "running"
              ? `${service} = {\n\tstate = running\n\tpid = 4242\n}`
              : `${service} = {\n\tstate = not running\n\tprogram = ${appPath}/Contents/MacOS/RomeComputerUse\n}`,
          stderr: "",
        };
      case "bootstrap":
        if (bootstrapFails) {
          // Another host bootstrapped the agent between our print and our bootstrap.
          if (raceWinner) state = "idle";
          throw new Error("Bootstrap failed: 5: Input/output error");
        }
        state = "idle";
        return { stdout: "", stderr: "" };
      case "bootout":
        state = "unloaded";
        return { stdout: "", stderr: "" };
      case "kickstart":
        state = "running";
        return { stdout: "", stderr: "" };
      default:
        throw new Error(`unexpected launchctl ${args.join(" ")}`);
    }
  });
  return { run, calls: () => run.mock.calls.map(([, args]) => args) };
}

it("registers an on-demand agent with no RunAtLoad or KeepAlive and kickstarts it", async () => {
  const fake = launchctl("unloaded");
  await expect(startHelperAgent({ homeDir: home, uid, execFile: fake.run })).resolves.toBe(
    "started",
  );
  const plist = await fs.readFile(launchAgentPath(home), "utf8");
  expect(plist).toBe(launchAgentPlist(appPath));
  expect(plist).not.toContain("RunAtLoad");
  expect(plist).not.toContain("KeepAlive");
  for (const key of ["Label", "ProgramArguments", "ProcessType", "LimitLoadToSessionType"])
    expect(plist).toContain(`<key>${key}</key>`);
  expect(plist).toContain(`<string>${appPath}/Contents/MacOS/RomeComputerUse</string>`);
  expect(plist).toContain("<string>--agent</string>");
  expect(fake.calls()).toEqual([
    ["print", service],
    ["bootstrap", domain, launchAgentPath(home)],
    ["kickstart", service],
  ]);
});

it("kickstarts a loaded agent whose helper exited, without reloading it", async () => {
  await startHelperAgent({ homeDir: home, uid, execFile: launchctl("unloaded").run });
  const fake = launchctl("idle");
  await expect(startHelperAgent({ homeDir: home, uid, execFile: fake.run })).resolves.toBe(
    "started",
  );
  expect(fake.calls()).toEqual([
    ["print", service],
    ["kickstart", service],
  ]);
});

it("leaves a running helper alone, even one started from another staged path", async () => {
  await startHelperAgent({ homeDir: home, uid, execFile: launchctl("unloaded").run });
  const same = launchctl("running");
  await expect(startHelperAgent({ homeDir: home, uid, execFile: same.run })).resolves.toBe(
    "running",
  );
  expect(same.calls()).toEqual([["print", service]]);

  const other = launchctl("running");
  const moved = "/opt/other/Rome Computer Use.app";
  await fs.writeFile(launchAgentPath(home), launchAgentPlist(moved));
  await expect(startHelperAgent({ homeDir: home, uid, execFile: other.run })).resolves.toBe(
    "running",
  );
  // Booting the agent out would end every other host's sessions.
  expect(other.calls()).toEqual([["print", service]]);
  expect(await fs.readFile(launchAgentPath(home), "utf8")).toBe(launchAgentPlist(moved));
});

it("reloads an idle agent whose staged path changed", async () => {
  await fs.mkdir(join(home, "Library/LaunchAgents"), { recursive: true });
  await fs.writeFile(launchAgentPath(home), "old");
  const fake = launchctl("idle");
  await startHelperAgent({ homeDir: home, uid, execFile: fake.run });
  expect(fake.calls().map(([command]) => command)).toEqual([
    "print",
    "print",
    "bootout",
    "bootstrap",
    "kickstart",
  ]);
  expect(await fs.readFile(launchAgentPath(home), "utf8")).toBe(launchAgentPlist(appPath));
  expect((await fs.readdir(join(home, "Library/LaunchAgents"))).sort()).toEqual([
    `${HELPER_LABEL}.plist`,
  ]);
});

it("kickstarts an agent another host bootstrapped first and reports a real failure", async () => {
  const raced = launchctl("unloaded", { bootstrapFails: true, raceWinner: true });
  await expect(startHelperAgent({ homeDir: home, uid, execFile: raced.run })).resolves.toBe(
    "started",
  );
  expect(raced.calls().map(([command]) => command)).toEqual([
    "print",
    "bootstrap",
    "print",
    "kickstart",
  ]);

  const broken = launchctl("unloaded", { bootstrapFails: true });
  await expect(
    startHelperAgent({ homeDir: home, uid: uid + 1, execFile: broken.run }),
  ).rejects.toThrow(/Bootstrap failed/);
  expect(broken.calls().map(([command]) => command)).not.toContain("kickstart");
});

it("shares one start between concurrent callers in a process", async () => {
  const fake = launchctl("unloaded");
  const results = await Promise.all([
    startHelperAgent({ homeDir: home, uid, execFile: fake.run }),
    startHelperAgent({ homeDir: home, uid, execFile: fake.run }),
  ]);
  expect(results).toEqual(["started", "started"]);
  expect(fake.calls().filter(([command]) => command === "kickstart")).toHaveLength(1);
});

it("escapes the program path and keeps the socket in the private run folder", () => {
  const plist = launchAgentPlist('/tmp/a&b<c>"d/Rome Computer Use.app');
  expect(plist).toContain("/tmp/a&amp;b&lt;c&gt;&quot;d/Rome Computer Use.app/Contents/MacOS/");
  expect(helperSocketPath(home)).toBe(join(home, ".rome-computer-use", "run", "helper.sock"));
});

it("requires an isolated agent home and executor in tests", async () => {
  const run = launchctl("unloaded").run;
  await expect(startHelperAgent({ homeDir: home })).rejects.toThrow("temporary home");
  await expect(startHelperAgent({ execFile: run })).rejects.toThrow("temporary home");
  expect(run).not.toHaveBeenCalled();
  expect(() => helperSocketPath()).toThrow("temporary helper home");
  expect(await fs.readdir(home)).toEqual([]);
});

it("rechecks a job that started while inspecting the old plist", async () => {
  const path = launchAgentPath(home);
  await fs.mkdir(join(home, "Library/LaunchAgents"), { recursive: true });
  await fs.writeFile(path, "old");
  const running = launchctl("running");
  running.run.mockResolvedValueOnce({ stdout: "state = not running", stderr: "" });
  await expect(startHelperAgent({ homeDir: home, uid, execFile: running.run })).resolves.toBe(
    "running",
  );
  expect(running.calls().map(([command]) => command)).toEqual(["print", "print"]);
  expect(await fs.readFile(path, "utf8")).toBe("old");
});

it("preserves the old plist on bootout failure and repairs a loaded program that differs from disk", async () => {
  const path = launchAgentPath(home);
  await fs.mkdir(join(home, "Library/LaunchAgents"), { recursive: true });
  await fs.writeFile(path, "old");
  const command = rs.fn<RunTool>(async (_tool, args) => {
    if (args[0] === "bootout") throw new Error("bootout failed");
    return { stdout: "state = not running\nprogram = /old/helper", stderr: "" };
  });
  await expect(startHelperAgent({ homeDir: home, uid, execFile: command })).rejects.toThrow(
    "bootout failed",
  );
  expect(await fs.readFile(path, "utf8")).toBe("old");
  await fs.writeFile(path, launchAgentPlist(appPath));
  const repaired = launchctl("idle");
  repaired.run.mockResolvedValueOnce({
    stdout: "state = not running\nprogram = /old/helper",
    stderr: "",
  });
  await startHelperAgent({ homeDir: home, uid, execFile: repaired.run });
  expect(repaired.calls().map(([command]) => command)).toEqual([
    "print",
    "print",
    "bootout",
    "bootstrap",
    "kickstart",
  ]);
  expect(await fs.readFile(path, "utf8")).toBe(launchAgentPlist(appPath));
});

it("waits for the bundle publisher to release its lock before querying or starting the service", async () => {
  const parent = join(home, ".rome-computer-use");
  await fs.mkdir(parent);
  const fake = launchctl("unloaded");
  let start: Promise<string> | undefined;
  await withHelperLock(parent, async () => {
    start = startHelperAgent({ homeDir: home, uid, execFile: fake.run });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fake.run).not.toHaveBeenCalled();
  });
  await expect(start).resolves.toBe("started");
});

it("leaves the loaded config and plist alone when launchctl cannot determine the service state", async () => {
  const run = rs.fn<RunTool>().mockRejectedValue(new Error("print timed out"));
  await expect(startHelperAgent({ homeDir: home, uid, execFile: run })).rejects.toThrow(
    "print timed out",
  );
  expect(run).toHaveBeenCalledTimes(1);
  await expect(fs.stat(launchAgentPath(home))).rejects.toMatchObject({ code: "ENOENT" });
});

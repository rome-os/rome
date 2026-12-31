import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPUTER_USE_GUIDE, COMPUTER_USE_USAGE } from "@rome-os/node-core";
import { expect, it } from "@rstest/core";

function run(
  args: string[],
  platform = process.platform,
  credential?: Record<string, unknown>,
  env: Record<string, string> = {},
) {
  const home = mkdtempSync(join(tmpdir(), "rome-cli-cu-"));
  if (credential) writeFileSync(join(home, "caller.json"), JSON.stringify(credential));
  const hooks = `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });`;
  try {
    return spawnSync(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(hooks)}`,
        "bin/rome-node.js",
        ...args,
      ],
      {
        encoding: "utf8",
        timeout: 5000,
        env: { ...process.env, HOME: home, ROME_NODE_CONFIG_DIR: home, ...env },
      },
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

it("has no local permission setup: the Rome Mac app grants window control", () => {
  expect(run(["help"]).stdout).not.toContain("computer-use");
  const result = run(["computer-use", "setup"]);
  expect(result.status).toBe(1);
});

const personal = { cloudUrl: "https://cloud.example", token: `romedev_${"a".repeat(43)}` };

it.each([
  "darwin",
  "linux",
] as const)("explains and accepts window commands for every caller on %s", (platform) => {
  const help = run(["help", "device", "run"], platform, personal);
  expect(help.status).toBe(0);
  for (const op of ["getApps", "bind", "observe", "refresh", "act", "unbind"])
    expect(help.stdout).toContain(`computer.${op}`);
  for (const term of [
    "when done",
    "3 minutes idle",
    "app_in_use",
    '"windows":[9]',
    '"windows":[9,12]',
    "{session, windows}. Replace the selected window IDs",
    "No background updates",
    '"windowId":12',
    "Focus never selects a target",
    "interrupted  The helper exited or timed out during this call, and the turn goes on",
    "decide whether to continue in chat or bind again",
    "Stopping a turn does not end its sessions, so a later turn can reuse a session ID",
    "stale",
    "blocked",
    "unavailable",
    "action_outcome_unknown, call computer.refresh",
    "SwiftUI buttons that rebuild their view",
    "if bind returns only a toolbar or empty groups",
    "send key_press cmd+a to replace existing text, then type_text",
    "--output window.png",
    '"action":"click","element":3',
    "needs_system_permission",
    "Grant access next to Let Rome use this Mac in Settings → Permissions",
  ])
    expect(help.stdout).toContain(term);
  // The help prints the text system.info publishes.
  expect(help.stdout).toContain(COMPUTER_USE_GUIDE.replace(/^/gm, "  "));
  for (const usage of Object.values(COMPUTER_USE_USAGE)) expect(help.stdout).toContain(usage);
  // This error comes before any device connection.
  for (const action of ["computer.refresh", "computer.act"]) {
    const params = {
      session: "s1",
      windowId: 9,
      screenshot: true,
      ...(action === "computer.act" ? { steps: [{ type: "click", element: 3 }] } : {}),
    };
    for (const credential of [
      personal,
      { version: 2, cloudUrl: personal.cloudUrl, signerSocket: "/run/rome.sock" },
    ]) {
      const result = run(
        ["device", "run", "device-id", action, "--args", JSON.stringify(params)],
        platform,
        credential,
      );
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout).error.code).toBe("screenshot_requires_binary");
    }
  }
  expect(help.stdout).not.toMatch(
    /sessionScopes|scope|actionId|binding|stopped|Resume|busy|30 minutes|ROME_CHAT_ID|Ownership|Rome instance/,
  );
});

it("shows device help whatever the daemon port, and reports the port when a command runs", () => {
  const port = { ROME_NODE_DAEMON_PORT: "not-a-port" };
  const help = run(["help", "device", "run"], "darwin", personal, port);
  expect(help.status).toBe(0);
  for (const term of ["exec", "fs.list", "--args", "computer.bind"])
    expect(help.stdout).toContain(term);
  const command = run(["device", "run", "device-id", "computer.getApps"], "darwin", personal, port);
  expect(command.status).toBe(1);
  expect(command.stderr).toContain("daemon port");
});

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPUTER_USE_GUIDE, COMPUTER_USE_USAGE } from "@rome-os/node-core";
import { expect, it } from "@rstest/core";

function run(
  args: string[],
  discoveryError?: string,
  platform = process.platform,
  credential?: Record<string, unknown>,
  env: Record<string, string> = {},
) {
  const home = mkdtempSync(join(tmpdir(), "rome-cli-cu-"));
  if (credential) writeFileSync(join(home, "caller.json"), JSON.stringify(credential));
  const path = join(home, ".rome-computer-use", "opt-in.json");
  const hooks = `
    Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });
    import { registerHooks } from "node:module";
    import { pathToFileURL } from "node:url";
    const source = \`
      import { readFileSync } from "node:fs";
      import { setComputerUseOptIn as persist } from "rome-node-test:host";
      const statePath = ${JSON.stringify(path)};
      export function setComputerUseOptIn(value, options) {
        return persist(value, { ...options, path: statePath });
      }
      export async function discoverHelper() {
        const code = ${JSON.stringify(discoveryError)};
        if (code) throw Object.assign(new Error(code), { code });
        return "/Applications/Rome Computer Use.app";
      }
      export async function launchPermissionSetup({ signal, ...options }) {
        const { optedIn, source } = JSON.parse(readFileSync(statePath, "utf8"));
        if (!optedIn || source !== "setup") throw new Error("opt-in must precede launch");
        console.log(JSON.stringify(options));
      }
    \`;
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === "rome-node-test:host") {
          return nextResolve("@rome-os/node-core/host", {
            ...context,
            parentURL: pathToFileURL(process.cwd() + "/bin/rome-node.js").href,
          });
        }
        if (specifier === "@rome-os/node-core/host") {
          return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) };
        }
        return nextResolve(specifier, context);
      },
    });
  `;
  try {
    const result = spawnSync(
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
    return {
      ...result,
      optIn: existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined,
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

it("launches the local guide with the selected pane and locale", () => {
  const result = run(["computer-use", "setup", "--pane", "screen-recording", "--locale", "ja-JP"]);
  expect(result.status).toBe(0);
  expect(result.optIn).toMatchObject({ version: 1, optedIn: true, source: "setup" });
  const [options, guidance] = result.stdout.trim().split("\n");
  expect(JSON.parse(options)).toEqual({
    appPath: "/Applications/Rome Computer Use.app",
    pane: "screen-recording",
    locale: "ja-JP",
  });
  expect(guidance).toContain("System Settings");
});

it("shows help and rejects invalid or duplicate options before launching", () => {
  expect(run(["computer-use", "setup", "--help"]).stdout).toContain("[--pane");
  for (const args of [
    ["--pane", "unknown"],
    ["--pane", "all", "--pane", "accessibility"],
    ["--locale", "en", "--locale", "ja"],
  ]) {
    const result = run(["computer-use", "setup", ...args]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.optIn).toBeUndefined();
    expect(result.stderr).toContain(args[0]);
  }
});

it.each([
  ["computer_use_unsupported_platform", "available on macOS"],
  ["computer_use_helper_missing", "Install the latest Rome Node"],
  ["invalid_helper_bundle", "Install the latest signed helper"],
  ["invalid_request", "does not support guided permission setup"],
  ["startup_timeout", "did not finish opening in time"],
])("prints guidance for %s without opening the guide", (code, message) => {
  const result = run(["computer-use", "setup"], code);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain(message);
  expect(result.optIn).toBeUndefined();
});

const personal = { cloudUrl: "https://cloud.example", token: `romedev_${"a".repeat(43)}` };

it.each([
  "darwin",
  "linux",
] as const)("explains and accepts window commands for every caller on %s", (platform) => {
  const help = run(["help", "device", "run"], undefined, platform, personal);
  expect(help.status).toBe(0);
  for (const op of ["windows", "bind", "observe", "act", "unbind"])
    expect(help.stdout).toContain(`computer.${op}`);
  for (const term of [
    "when done",
    "3 minutes idle",
    "After each observe, read covering",
    "Answer or close what covers the window before going on",
    "Keys go only to the window",
    "ask the person to answer such a window",
    "Binding a window again returns its session",
    "interrupted  The helper exited or timed out during this call, and the turn goes on",
    "decide whether to continue in chat or bind again",
    "Stopping a turn does not end its sessions, so a later turn can reuse a session ID",
    "stale",
    "blocked",
    "unavailable",
    "action_outcome_unknown, observe",
    "--output window.png",
    '"steps":[{"type":"click","element":3}]',
    "needs_system_permission",
    "rome-node computer-use setup",
  ])
    expect(help.stdout).toContain(term);
  // The help prints the text system.info publishes.
  expect(help.stdout).toContain(COMPUTER_USE_GUIDE.replace(/^/gm, "  "));
  for (const usage of Object.values(COMPUTER_USE_USAGE)) expect(help.stdout).toContain(usage);
  // This error comes before any device connection.
  const args = [
    "device",
    "run",
    "device-id",
    "computer.observe",
    "--args",
    '{"session":"s1","screenshot":true}',
  ];
  for (const credential of [
    personal,
    { version: 2, cloudUrl: personal.cloudUrl, signerSocket: "/run/rome.sock" },
  ]) {
    const result = run(args, undefined, platform, credential);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe("screenshot_requires_binary");
  }
  expect(help.stdout).not.toMatch(
    /actionId|binding|stopped|Resume|busy|30 minutes|ROME_CHAT_ID|Ownership|Rome instance/,
  );
});

it("shows device help whatever the daemon port, and reports the port when a command runs", () => {
  const port = { ROME_NODE_DAEMON_PORT: "not-a-port" };
  const help = run(["help", "device", "run"], undefined, "darwin", personal, port);
  expect(help.status).toBe(0);
  for (const term of ["exec", "fs.list", "--args", "computer.bind"])
    expect(help.stdout).toContain(term);
  const command = run(
    ["device", "run", "device-id", "computer.windows"],
    undefined,
    "darwin",
    personal,
    port,
  );
  expect(command.status).toBe(1);
  expect(command.stderr).toContain("daemon port");
});

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "@rstest/core";

function run(
  args: string[],
  discoveryError?: string,
  platform = process.platform,
  credential?: Record<string, unknown>,
  env: Record<string, string> = {},
  cloudUnavailable = false,
) {
  const home = mkdtempSync(join(tmpdir(), "rome-cli-cu-"));
  if (credential) writeFileSync(join(home, "caller.json"), JSON.stringify(credential));
  const path = join(home, ".rome-computer-use", "opt-in.json");
  const requests = join(home, "requests");
  const hooks = `
    Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });
    import { appendFileSync } from "node:fs";
    import { registerHooks } from "node:module";
    import { pathToFileURL } from "node:url";
    if (${cloudUnavailable}) {
      globalThis.fetch = async (url) => {
        appendFileSync(${JSON.stringify(requests)}, new URL(url).pathname + "\\n");
        throw new Error("Cloud unavailable");
      };
    }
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
      requests: existsSync(requests) ? readFileSync(requests, "utf8").trim().split("\n") : [],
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
const server = { ...personal, instance: true };

it("refuses a legacy caller after one failed Cloud check", () => {
  const result = run(
    ["device", "run", "device-id", "computer.windows"],
    undefined,
    process.platform,
    personal,
    { ROME_INSTANCE_TOKEN: "romeinst_test" },
    true,
  );
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.requests).toEqual(["/api/instance/whoami"]);
  expect(JSON.parse(result.stderr).error).toMatchObject({
    kind: "unavailable",
    details: { code: "computer_use_local_caller" },
    message: expect.stringContaining("Rome instance"),
  });
});

it.each([
  "darwin",
  "linux",
] as const)("hides and refuses window actions for a personal caller on %s", (platform) => {
  const help = run(["help", "device", "run"], undefined, platform, personal);
  expect(help.status).toBe(0);
  expect(help.stdout).not.toMatch(/\bcomputer\.[a-z_]+/);
  expect(help.stdout).toContain("fs.list");
  expect(help.stdout).toContain("exec");
  const result = run(
    ["device", "run", "device-id", "computer.windows"],
    undefined,
    platform,
    personal,
  );
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stderr).error).toMatchObject({
    kind: "unavailable",
    details: { code: "computer_use_local_caller" },
    message: expect.stringContaining("Rome instance"),
  });
});

it.each([
  "darwin",
  "linux",
] as const)("explains and accepts instance window commands on %s", (platform) => {
  const help = run(["help", "device", "run"], undefined, platform, server);
  expect(help.status).toBe(0);
  for (const op of ["windows", "bind", "observe", "act", "unbind"])
    expect(help.stdout).toContain(`computer.${op}`);
  for (const term of [
    "when done",
    "3 minutes idle",
    "interrupted   A capture ended, or the helper exited or timed out, during this call",
    "After capture_ended, such as Stop Sharing, the session stays",
    "Decide whether to call again, bind again or go on another way",
    "not end its sessions, so a later turn of this chat can reuse the session ID",
    "stale",
    "blocked",
    "unavailable",
    "action_outcome_unknown, observe",
    "--output window.png",
    '"steps":[{"type":"key_press","key":"cmd+s"}]',
  ])
    expect(help.stdout).toContain(term);
  // This error comes after caller admission and before any device connection.
  const args = [
    "device",
    "run",
    "device-id",
    "computer.observe",
    "--args",
    '{"session":"s1","screenshot":true}',
  ];
  for (const credential of [
    server,
    { version: 2, cloudUrl: personal.cloudUrl, signerSocket: "/run/rome.sock" },
  ]) {
    const result = run(args, undefined, platform, credential);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe("screenshot_requires_binary");
  }
  expect(help.stdout).not.toMatch(/actionId|binding|stopped|Resume|busy|30 minutes/);
});

it("shows device help whatever the daemon port, and reports the port when a command runs", () => {
  const port = { ROME_NODE_DAEMON_PORT: "not-a-port" };
  const generic = run(["help", "device", "run"], undefined, "darwin", personal, port);
  expect(generic.status).toBe(0);
  for (const term of ["exec", "fs.list", "--args"]) expect(generic.stdout).toContain(term);
  expect(generic.stdout).not.toMatch(/\bcomputer\.[a-z_]+/);
  const instance = run(["help", "device", "run"], undefined, "darwin", server, port);
  expect(instance.status).toBe(0);
  expect(instance.stdout).toContain("computer.bind");
  const command = run(
    ["device", "run", "device-id", "computer.windows"],
    undefined,
    "darwin",
    server,
    port,
  );
  expect(command.status).toBe(1);
  expect(command.stderr).toContain("daemon port");
});

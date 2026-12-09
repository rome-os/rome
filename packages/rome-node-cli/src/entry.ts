import { parseArgs } from "node:util";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import {
  isRecord,
  cloudOrigin,
  validId,
  computerRefusal,
  type ActionResponse,
} from "@rome-os/node-core";
import { authorizeServer, configureCaller, configureSignerCaller } from "@rome-os/node-core/auth";
import {
  createNodeClient,
  CallerConfigurationError,
  DeviceActionError,
  nodeConfigFromEnvironment,
  readOptionalCallerCredential,
  daemonStatus,
  startDaemon,
  stopDaemon,
  type NodeConfig,
} from "@rome-os/node-core/client";
import { readHostConfig, updateHostConfig, WEB_CONFIG_FILE } from "./host-config.js";
import { commandHelp } from "./help.js";
import { copyRequest } from "./copy.js";
import { CLI_AUDIT_HINT, cliAuditPath, runAudit } from "./audit.js";
import type { ConnectUi } from "./connect-ui.js";
import { loadConnectUi } from "./load-connect-ui.js";

const version = (): string | undefined => {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  } catch {
    return undefined;
  }
};

const failed = (response: ActionResponse) =>
  !response.ok ||
  (isRecord(response.result) &&
    Object.hasOwn(response.result, "exitCode") &&
    response.result.exitCode !== 0);

async function readInput(path: string): Promise<Uint8Array> {
  if (path !== "-") return readFile(path);
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function saveScreenshot(path: string, body: Uint8Array): Promise<void> {
  const part = `${path}.${randomUUID()}.part`;
  const file = await open(part, "wx", 0o600);
  try {
    try {
      await file.writeFile(body);
    } finally {
      await file.close();
    }
    await rename(part, path);
  } finally {
    await rm(part, { force: true });
  }
}

function write(stream: NodeJS.WriteStream, data: string | Uint8Array): Promise<void> {
  return new Promise((resolve, reject) =>
    stream.write(data, (error) => (error ? reject(error) : resolve())),
  );
}

function progressPrinter() {
  const started = Date.now();
  let last = 0;
  const mib = (bytes: number) => (bytes / 1024 / 1024).toFixed(1);
  return (progress: { bytes: number; total: number }, final = false) => {
    const now = Date.now();
    if (!final && now - last < 1000 && progress.bytes !== progress.total) return;
    last = now;
    const percent = progress.total ? Math.floor((progress.bytes / progress.total) * 100) : 100;
    const ms = now - started;
    const rate = ms ? mib((progress.bytes / ms) * 1000) : "0.0";
    const line = `${mib(progress.bytes)} / ${mib(progress.total)} MiB (${percent}%) ${rate} MiB/s`;
    process.stderr.write(
      process.stderr.isTTY ? `\r${line}\x1b[K${final ? "\n" : ""}` : `${line}\n`,
    );
  };
}

async function withShutdown(run: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await run(controller.signal);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

/** Whether the saved caller is an instance's, for help text only. Any failure shows the generic help. */
async function instanceHelp(): Promise<boolean> {
  try {
    // The daemon port does not change which credential is saved, so help ignores an invalid one.
    const config = nodeConfigFromEnvironment({ ...process.env, ROME_NODE_DAEMON_PORT: undefined });
    return (await readOptionalCallerCredential(config))?.instance === true;
  } catch {
    return false;
  }
}

/**
 * Whether the saved caller is an instance's. A fixed token saved before instance callers were
 * marked is checked with ROME_INSTANCE_TOKEN, as `auth --server` does, and marked when Cloud
 * confirms both belong to the instance's owner. A running daemon accepts it from then on.
 */
async function instanceCaller(config: NodeConfig): Promise<boolean> {
  const credential = await readOptionalCallerCredential(config);
  if (credential?.instance) return true;
  const instanceToken = process.env.ROME_INSTANCE_TOKEN?.trim();
  if (!credential?.token || !instanceToken) return false;
  try {
    // The command reports the refusal as JSON on stderr.
    await authorizeServer(credential.cloudUrl, instanceToken, config, undefined, () => {});
  } catch {
    return false;
  }
  return (await readOptionalCallerCredential(config))?.instance === true;
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    strict: true,
    options: {
      help: { type: "boolean", short: "h" },
      cloud: { type: "string" },
      name: { type: "string" },
      args: { type: "string" },
      input: { type: "string" },
      output: { type: "string" },
      server: { type: "boolean" },
      "device-code": { type: "boolean" },
      db: { type: "string" },
      json: { type: "boolean" },
      follow: { type: "boolean", short: "f" },
      lines: { type: "string", short: "n" },
      since: { type: "string" },
      until: { type: "string" },
      action: { type: "string" },
      outcome: { type: "string" },
      text: { type: "string" },
      content: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      "assets-dir": { type: "string" },
      pane: { type: "string", multiple: true },
      locale: { type: "string", multiple: true },
    },
  });
  if (values.help || positionals.length === 0 || positionals[0] === "help") {
    const explicitTopic = positionals[0] === "help";
    const topic = explicitTopic ? positionals.slice(1) : positionals;
    const instance = topic[0] === "device" && topic[1] === "run" && (await instanceHelp());
    process.stdout.write(commandHelp(topic, explicitTopic, instance));
    return;
  }
  if (positionals[0] === "computer-use") {
    if (
      positionals[1] !== "setup" ||
      positionals.length !== 2 ||
      Object.keys(values).some((flag) => flag !== "pane" && flag !== "locale")
    ) {
      throw new Error("Run rome-node computer-use setup --help for usage.");
    }
    const pane = values.pane?.[0];
    if (
      (values.pane?.length ?? 0) > 1 ||
      (pane !== undefined &&
        pane !== "accessibility" &&
        pane !== "screen-recording" &&
        pane !== "all")
    ) {
      throw new Error("--pane accepts one of accessibility, screen-recording, or all.");
    }
    const locale = values.locale?.[0];
    if ((values.locale?.length ?? 0) > 1 || locale === "" || locale?.startsWith("-")) {
      throw new Error("--locale accepts one language tag.");
    }
    const { discoverHelper, launchPermissionSetup, setComputerUseOptIn } = await import(
      "@rome-os/node-core/host"
    );
    await withShutdown(async (signal) => {
      try {
        const appPath = await discoverHelper();
        try {
          setComputerUseOptIn(true, { source: "setup" });
        } catch {
          // Allow opening the permission guide even if the preference file cannot be written.
        }
        await launchPermissionSetup({ appPath, pane, locale, signal });
      } catch (error) {
        const code = error instanceof Error && "code" in error ? error.code : undefined;
        switch (code) {
          case "computer_use_unsupported_platform":
            throw new Error("Computer Use permission setup is available on macOS.");
          case "computer_use_helper_missing":
            throw new Error(
              "Rome Computer Use.app is missing. Install the latest Rome Node with optional dependencies or set ROME_NODE_COMPUTER_USE_HELPER to the signed helper app.",
            );
          case "invalid_helper_bundle":
            throw new Error(
              "Could not verify Rome Computer Use.app. Install the latest signed helper or check ROME_NODE_COMPUTER_USE_HELPER.",
            );
          case "invalid_request":
            throw new Error(
              "This Rome Computer Use.app does not support guided permission setup. Install the latest Rome Node or Rome Desktop.",
            );
          case "startup_timeout":
            throw new Error(
              "Rome Computer Use did not finish opening in time. If the guide appeared, continue there; otherwise run setup again from a signed-in macOS desktop session.",
            );
          default:
            throw new Error(
              "Could not open the permission guide. Run setup from a signed-in macOS desktop session.",
              { cause: error },
            );
        }
      }
      process.stdout.write(
        "Follow the Rome Computer Use guide in System Settings to grant permissions.\n",
      );
    });
    return;
  }
  if (values.pane || values.locale) {
    throw new Error("--pane and --locale are only supported by rome-node computer-use setup.");
  }
  const config = nodeConfigFromEnvironment(process.env);
  if (values.server && !(positionals[0] === "auth" && positionals.length === 1))
    throw new Error("--server is only supported by rome-node auth.");
  if (values["device-code"] && !(positionals[0] === "connect" && positionals.length === 1))
    throw new Error("--device-code is only supported by rome-node connect.");
  const webOptions = ["host", "port", "assets-dir"] as const;
  if (positionals[0] !== "web" && webOptions.some((option) => values[option] !== undefined))
    throw new Error(
      `--${webOptions.find((option) => values[option] !== undefined)} is only supported by rome-node web.`,
    );
  if (
    (values.input !== undefined || values.output !== undefined) &&
    !(positionals[0] === "device" && positionals[1] === "run")
  )
    throw new Error("--input and --output are only supported by rome-node device run.");
  const auditOptions = [
    "db",
    "json",
    "follow",
    "lines",
    "since",
    "until",
    "action",
    "outcome",
    "text",
    "content",
  ] as const;
  if (positionals[0] !== "audit" && auditOptions.some((option) => values[option] !== undefined))
    throw new Error(
      `--${auditOptions.find((option) => values[option] !== undefined)} is only supported by rome-node audit.`,
    );
  if (positionals[0] === "execution") {
    const [, mode] = positionals;
    if (positionals.length > 2 || (mode !== undefined && mode !== "on" && mode !== "off")) {
      throw new Error("Usage: rome-node execution [on|off]");
    }
    const path = join(config.directory, WEB_CONFIG_FILE);
    if (mode !== undefined) await updateHostConfig(path, { executionEnabled: mode === "on" });
    const { executionEnabled, diagnostic } = readHostConfig(path);
    process.stdout.write(
      (diagnostic ?? `Remote execution is ${executionEnabled ? "on" : "off"}.`) + "\n",
    );
    return;
  }
  if (positionals[0] === "web") {
    if (positionals.length !== 1) throw new Error("Usage: rome-node web [options]");
    const host = values.host ?? process.env.ROME_NODE_WEB_HOST ?? "127.0.0.1";
    const portText = values.port ?? process.env.ROME_NODE_WEB_PORT ?? "4310";
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error("--port must be an integer between 0 and 65535.");
    }
    const [{ startWebServer }, { parseAllowedSetupHosts }] = await Promise.all([
      import("./web/server.js"),
      import("./web/auth.js"),
    ]);
    await withShutdown(async (signal) => {
      const running = await startWebServer({
        host,
        port,
        configDirectory: config.directory,
        cloudUrl: values.cloud ?? process.env.ROME_NODE_CLOUD_URL,
        explicitCloudUrl:
          values.cloud !== undefined || process.env.ROME_NODE_CLOUD_URL !== undefined,
        name: values.name ?? process.env.ROME_NODE_NAME,
        explicitName: values.name !== undefined || process.env.ROME_NODE_NAME !== undefined,
        assetsDir: values["assets-dir"] ?? process.env.ROME_NODE_WEB_ASSETS_DIR,
        password: process.env.ROME_NODE_UI_PASSWORD,
        allowedSetupHosts: parseAllowedSetupHosts(process.env.ROME_NODE_UI_SETUP_HOSTS),
        version: version(),
      });
      try {
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
      } finally {
        await running.close();
      }
    });
    return;
  }
  if (positionals[0] === "audit") {
    const { AuditStore } = await import("@rome-os/node-core/host");
    await runAudit(
      positionals,
      values,
      (path) => AuditStore.open({ path, entry: "cli", hint: CLI_AUDIT_HINT, readOnly: true }),
      cliAuditPath(config.directory),
    );
    return;
  }
  if (positionals[0] === "cp") {
    if (positionals.length !== 3) throw new Error("Usage: rome-node cp <src> <dst>");
    const request = copyRequest(positionals[1], positionals[2], process.cwd());
    const client = createNodeClient(config);
    const print = progressPrinter();
    try {
      const summary = await client.copy(request, { onProgress: (progress) => print(progress) });
      print({ bytes: summary.bytes, total: summary.bytes }, true);
      process.stdout.write(`${JSON.stringify(summary)}\n`);
    } finally {
      client.disconnect();
    }
    return;
  }
  if (positionals[0] === "auth" && positionals[1] === "status" && positionals.length === 2) {
    const credential = await readOptionalCallerCredential(config);
    process.stdout.write(
      `${JSON.stringify(credential ? { configured: true, cloudUrl: credential.cloudUrl } : { configured: false })}\n`,
    );
    return;
  }
  if (positionals[0] === "auth" && positionals.length === 1) {
    const cloudUrl = cloudOrigin(values.cloud ?? "https://romeos.cc");
    if (values.server) {
      const signerSocket = process.env.ROME_SIGNER_SOCKET?.trim();
      if (signerSocket) await configureSignerCaller(cloudUrl, signerSocket, config);
      else {
        let upgradeFailure: Error | undefined;
        await authorizeServer(
          cloudUrl,
          process.env.ROME_INSTANCE_TOKEN,
          config,
          () => {
            process.stderr.write(
              "Rome Cloud is temporarily unavailable. Retrying server authorization.\n",
            );
          },
          (error) => {
            upgradeFailure = error;
          },
        );
        if (upgradeFailure) throw upgradeFailure;
      }
      process.stdout.write(`${JSON.stringify({ configured: true })}\n`);
      return;
    }
    if (process.stdin.isTTY)
      throw new Error("Pass the communication token through stdin, not command arguments.");
    if (await daemonStatus(config))
      throw new Error("Stop the CLI daemon before changing credentials: rome-node daemon stop");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      const buffer = Buffer.from(chunk);
      size += buffer.length;
      if (size > 1024) throw new Error("Invalid communication token.");
      chunks.push(buffer);
    }
    const token = Buffer.concat(chunks).toString("utf8").trim();
    await configureCaller(cloudUrl, token, config);
    process.stdout.write(`${JSON.stringify({ configured: true })}\n`);
    return;
  }
  if (positionals[0] === "daemon") {
    if (positionals.length > 2) throw new Error("Invalid daemon command.");
    const operation = positionals[1] ?? "start";
    if (operation === "serve") {
      const { serveDaemon } = await import("@rome-os/node-core/daemon");
      await withShutdown((signal) => serveDaemon(config, signal));
      return;
    }
    if (operation === "stop") {
      await stopDaemon(config);
      process.stdout.write(`${JSON.stringify({ running: false })}\n`);
      return;
    }
    if (operation !== "start" && operation !== "status") throw new Error("Unknown daemon command.");
    const state = operation === "start" ? await startDaemon(config) : await daemonStatus(config);
    process.stdout.write(
      `${JSON.stringify(state ? { running: true, pid: state.pid } : { running: false })}\n`,
    );
    return;
  }
  if (positionals[0] === "watch" && positionals.length === 1) {
    await withShutdown(async (signal) => {
      const client = createNodeClient(config);
      let finish!: () => void;
      const stopped = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const stop = () => {
        client.disconnect();
        finish();
      };
      signal.addEventListener("abort", stop, { once: true });
      try {
        if (signal.aborted) return;
        await client.subscribe("connection", (event) =>
          process.stdout.write(`${JSON.stringify(event)}\n`),
        );
        await stopped;
      } finally {
        signal.removeEventListener("abort", stop);
        client.disconnect();
      }
    });
    return;
  }
  if (positionals[0] === "connect" && positionals.length === 1) {
    const {
      AuditStore,
      connectHost,
      connectLimitedHost,
      defaultDeviceName,
      loginDevice,
      loginDeviceCode,
      createFileCredentialStore,
    } = await import("@rome-os/node-core/host");
    const { connectWithDeviceSwitch } = await import("./device-switch.js");
    const name = values.name ?? defaultDeviceName();
    const audit = await AuditStore.open({
      path: cliAuditPath(config.directory),
      entry: "cli",
      hint: CLI_AUDIT_HINT,
      version: version(),
    });
    // Connects anyway, so system.info can tell the account why requests are refused.
    if (audit.state.state === "unavailable")
      process.stderr.write(
        `Audit log unavailable: ${audit.state.message}\nRemote requests will be refused until it is fixed. Run rome-node audit status.\n`,
      );
    else process.stderr.write(`Audit log: ${audit.path}\n`);
    // On a terminal, the status screen replaces the Connection lines once sign-in is over.
    const screen = process.stdout.isTTY ? await loadConnectUi() : undefined;
    let ui: ConnectUi | undefined;
    const cloud = values.cloud ?? "https://romeos.cc";
    await withShutdown(
      (shutdown) =>
        connectWithDeviceSwitch(
          join(config.directory, WEB_CONFIG_FILE),
          shutdown,
          ({ diagnostic, executionEnabled }) => {
            if (diagnostic) process.stderr.write(diagnostic + "\n");
            if (!executionEnabled)
              process.stderr.write(
                "Remote execution is off. Connecting in limited mode (computer_use_off).\n",
              );
          },
          (enabled, signal, executionEnabled) => {
            const hostOptions = {
              executionEnabled,
              cloudUrl: cloud,
              name,
              signal,
              credentials: createFileCredentialStore(join(config.directory, "credential.json")),
              authorize: (origin: string, deviceName: string, abort: AbortSignal) =>
                values["device-code"]
                  ? loginDeviceCode(origin, deviceName, abort, (prompt) => {
                      process.stderr.write(
                        `Open this URL in a browser on another device:\n${prompt.verificationUri}\n` +
                          `User code: ${prompt.userCode}\n` +
                          `Or open: ${prompt.verificationUriComplete}\n` +
                          `Expires in ${prompt.expiresIn} seconds. Waiting for approval. Ctrl+C cancels.\n`,
                      );
                    })
                  : loginDevice(origin, deviceName, abort, (url) => {
                      process.stderr.write(
                        `Open this URL in your browser to authorize ${deviceName}:\n${url}\n`,
                      );
                    }),
              onEvent: (
                event: Parameters<NonNullable<Parameters<typeof connectHost>[0]["onEvent"]>>[0],
              ) => {
                if (event.type === "authorization_required")
                  process.stderr.write(
                    enabled
                      ? "While connect is running, Rome instances in your account can execute programs and read or change files as your OS user.\n"
                      : "Remote execution is disabled in web-config.json; this device will connect in limited mode and refuse remote actions.\n",
                  );
                else if (event.type === "retrying")
                  process.stderr.write(
                    "Rome Cloud is unavailable; keeping credentials and retrying.\n",
                  );
                else if (event.type === "device" && screen) {
                  ui?.stop();
                  ui = screen.startConnectUi(audit, {
                    name: event.name,
                    deviceId: event.deviceId,
                    cloud,
                  });
                } else if (event.type === "device")
                  process.stderr.write(`Device: ${event.name}\nDevice ID: ${event.deviceId}\n`);
                else if (ui) ui.setStatus(event.status);
                else process.stderr.write(`Connection: ${event.status}\n`);
              },
            };
            return enabled
              ? connectHost({ ...hostOptions, audit })
              : connectLimitedHost(hostOptions);
          },
        ).run,
    ).finally(() => {
      ui?.stop();
      audit.close();
    });
    return;
  }
  if (positionals[0] !== "device") throw new Error("Unknown command. Run rome-node --help.");
  const [, command, deviceId, action] = positionals;
  const listing = positionals.length === 1;
  if (
    !listing &&
    !(["describe", "remove"].includes(command) && positionals.length === 3) &&
    !(["run", "rename"].includes(command) && positionals.length === 4)
  )
    throw new Error("Invalid device command. Run rome-node --help.");
  const computer = command === "run" && action.startsWith("computer.");
  function refuse(code: string, message?: string, output: NodeJS.WriteStream = process.stderr) {
    const response = computerRefusal(code);
    if (message) response.error.message = message;
    output.write(JSON.stringify(response) + "\n");
    process.exitCode = 1;
  }
  if (computer && !(await instanceCaller(config))) return refuse("computer_use_local_caller");
  if (!listing && !validId(deviceId)) {
    if (computer) return refuse("invalid_request", "Choose a device ID from rome-node device.");
    throw new Error("Invalid device ID.");
  }
  let args: unknown = {};
  if (values.args) {
    try {
      args = JSON.parse(values.args);
    } catch {
      if (computer) return refuse("invalid_request", "Pass a JSON object to --args.");
      throw new Error("--args must contain valid JSON.");
    }
  }
  if (computer) {
    if (!isRecord(args) || Object.hasOwn(args, "chat"))
      return refuse(
        "invalid_request",
        "Pass an argument object and let ROME_CHAT_ID supply the chat.",
      );
    const capture =
      action === "computer.observe" ? args : action === "computer.act" ? args.observe : undefined;
    if (
      isRecord(capture) &&
      capture.screenshot === true &&
      (!values.output || values.output === "-")
    ) {
      return refuse("screenshot_requires_binary", undefined, process.stdout);
    }
    const chat = process.env.ROME_CHAT_ID;
    if (chat) args = { ...args, chat };
  }
  const client = createNodeClient(config);
  try {
    if (listing) {
      process.stdout.write(`${JSON.stringify(await client.listDevices())}\n`);
      return;
    }
    if (command === "rename" || command === "remove") {
      if (command === "rename") await client.renameDevice(deviceId, action);
      else await client.removeDevice(deviceId);
      process.stdout.write(`${JSON.stringify({ type: "response", ok: true, result: {} })}\n`);
      return;
    }
    if (values.input !== undefined || values.output !== undefined) {
      const output = values.output ?? "-";
      const input = values.input === undefined ? undefined : await readInput(values.input);
      const { response, body } = await client.runBinary(deviceId, action, args, input);
      // A failed action leaves an existing output file unchanged.
      if (output === "-") await write(process.stdout, body);
      else if (
        response.ok &&
        (action === "computer.observe" || action === "computer.act") &&
        isRecord(response.result) &&
        response.result.screenshot
      )
        await saveScreenshot(output, body);
      else if (response.ok) await writeFile(output, body);
      await write(
        output === "-" ? process.stderr : process.stdout,
        `${JSON.stringify(response)}\n`,
      );
      if (failed(response)) process.exitCode = 1;
      return;
    }
    const result =
      command === "describe"
        ? await client.describe(deviceId)
        : await client.run(deviceId, action, args);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (failed(result)) process.exitCode = 1;
  } finally {
    client.disconnect();
  }
}

main().catch((error: unknown) => {
  if (error instanceof DeviceActionError) {
    process.stdout.write(`${JSON.stringify(error.response)}\n`);
    process.exitCode = 1;
    return;
  }
  if (error instanceof CallerConfigurationError) {
    const messages = {
      not_configured:
        "Configure a communication token with rome-node auth --cloud <origin> using stdin first.",
      daemon_running: "Stop the CLI daemon before changing credentials: rome-node daemon stop",
      instance_token_required:
        "Server authorization requires ROME_INSTANCE_TOKEN in the environment.",
    };
    process.stderr.write(`${messages[error.code]}\n`);
    process.exitCode = 1;
    return;
  }
  process.stderr.write(`${error instanceof Error ? error.message : "Rome Node failed."}\n`);
  process.exitCode = 1;
});

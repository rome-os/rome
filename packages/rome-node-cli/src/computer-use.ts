import type { ComputerUseHostOptions, HelperState } from "@rome-os/node-core/host";

type Host = typeof import("@rome-os/node-core/host");

export interface ComputerUseCommand {
  command: "setup" | "on" | "off" | "allow-any-caller";
  on?: boolean;
  locale?: string;
}

/**
 * How a connected rome-node reaches Computer Use: it stages its packaged helper and starts the
 * launch agent only once Rome first asks this Mac about Computer Use.
 */
export function hostComputerUse(
  host: Pick<Host, "createHelperSetup" | "packagedHelperPath">,
  version: string,
  error: (message: string) => void,
): ComputerUseHostOptions {
  const helper = host.createHelperSetup({
    templatePath: host.packagedHelperPath(),
    log: { warn: () => {}, error },
  });
  return {
    caller: { kind: "cli", version },
    ensureHelper: (options) => helper.ensure(options),
  };
}

/** Reads `rome-node computer-use <command>`. Throws a usage error for anything else. */
export function parseComputerUse(positionals: string[], locale?: string): ComputerUseCommand {
  const [, command, value] = positionals;
  if (command === "setup" && positionals.length === 2) return { command, locale };
  if (locale !== undefined)
    throw new Error("--locale is only supported by rome-node computer-use setup.");
  if ((command === "on" || command === "off") && positionals.length === 2) return { command };
  if (
    command === "allow-any-caller" &&
    positionals.length === 3 &&
    (value === "on" || value === "off")
  )
    return { command, on: value === "on" };
  throw new Error("Run rome-node computer-use --help for usage.");
}

function describe(state: Partial<HelperState>) {
  const lines: string[] = [];
  if (state.switch !== undefined) lines.push(`Computer Use: ${state.switch ? "on" : "off"}`);
  if (state.allowAnyCaller !== undefined)
    lines.push(`Allow any caller: ${state.allowAnyCaller ? "on" : "off"}`);
  if (state.permissions)
    lines.push(
      `Accessibility: ${state.permissions.accessibility ? "granted" : "missing"}`,
      `Screen Recording: ${state.permissions.screenRecording ? "granted" : "missing"}`,
    );
  return `${lines.join("\n")}\n`;
}

function explain(error: unknown): Error {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  const details =
    error instanceof Error && "details" in error
      ? (error.details as { retryAfterMs?: number; update?: string })
      : {};
  switch (code) {
    case "computer_use_unsupported_platform":
      return new Error("Computer Use runs on macOS.");
    case "computer_use_helper_missing":
      return new Error(
        "Rome Computer Use.app is missing. Install the latest Rome Node with optional dependencies, or the Rome app.",
      );
    case "helper_unavailable":
      return new Error(
        "Rome Computer Use is not running. Run rome-node computer-use setup from a signed-in macOS desktop session.",
      );
    case "unsafe_socket":
      return new Error(
        "The Rome Computer Use socket in ~/.rome-computer-use/run is not private to this user, so it was not used.",
      );
    case "invalid_helper_bundle":
      return new Error("The running Rome Computer Use is not Rome's signed helper.");
    case "not_admitted":
      return new Error(
        "Rome Computer Use does not admit rome-node. Turn on Allow any caller with rome-node computer-use allow-any-caller on, or in the Rome app's settings.",
      );
    case "rate_limited":
      return new Error(
        `Rome Computer Use asked recently. Try again in ${Math.ceil((details.retryAfterMs ?? 0) / 60_000)} minutes, or turn it on in the Rome app's settings.`,
      );
    case "upgrade_required":
      return new Error(
        details.update === "helper"
          ? "Rome Computer Use on this Mac is older than rome-node. Update the Rome app, or run rome-node computer-use setup from the latest Rome Node."
          : "Rome Computer Use on this Mac is newer than rome-node. Update Rome Node.",
      );
    default:
      return new Error("Could not reach Rome Computer Use.", { cause: error });
  }
}

/**
 * Runs a `rome-node computer-use` command against the helper of this Mac user. Setup stages the
 * helper and its launch agent first. The other commands talk to a helper already running.
 */
export async function runComputerUse(
  { command, on, locale }: ComputerUseCommand,
  {
    host,
    version,
    signal,
    out,
  }: { host: Host; version: string; signal: AbortSignal; out: (text: string) => void },
): Promise<void> {
  try {
    if (process.platform !== "darwin")
      throw Object.assign(new Error(), { code: "computer_use_unsupported_platform" });
    if (command === "setup") {
      const setup = host.createHelperSetup({
        templatePath: host.packagedHelperPath(),
        log: { warn: () => {}, error: () => {} },
      });
      if (!(await setup.ensure({ force: true })))
        throw Object.assign(new Error(), { code: "computer_use_helper_missing" });
    }
    const connection = await host.HelperConnection.open({
      caller: { kind: "cli", version },
      locale,
      signal,
      allowUnadmitted: command !== "setup" && command !== "on",
    });
    try {
      if (command === "allow-any-caller") {
        out(describe(await connection.call("allow_any_caller", { on: on! }, { signal })));
        return;
      }
      if (command === "off") {
        out(describe(await connection.call("set_switch", { on: false }, { signal })));
        return;
      }
      const state = await connection.call("set_switch", { on: true }, { signal });
      if (command === "setup") {
        const guide = await connection.call("open_permission_guide", undefined, { signal });
        if (guide.opened)
          out(
            "Follow the Rome Computer Use guide in System Settings to grant the missing permissions.\n",
          );
      }
      out(describe(state));
    } finally {
      connection.close();
    }
  } catch (error) {
    throw explain(error);
  }
}

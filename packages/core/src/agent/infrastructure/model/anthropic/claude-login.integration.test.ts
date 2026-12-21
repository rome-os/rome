import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@rstest/core";
import * as pty from "node-pty";
import { TERMINAL_COMMAND_PRESETS } from "../../../../terminal-server.js";
import { createClaudeLoginWatcher, stripAnsi } from "./claude-login-watch.js";

const LINK_DEADLINE_MS = 45_000;

/** The Claude Code binary the agent SDK ships for this machine. */
function bundledClaude(): string {
  const sdk = createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk");
  const fromSdk = createRequire(sdk);
  const platform = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  for (const name of [platform, `${platform}-musl`]) {
    try {
      return fromSdk.resolve(`${name}/claude`);
    } catch {
      // Linux hosts may carry either libc build; try the other one.
    }
  }
  throw new Error(`the agent SDK ships no Claude Code binary for ${platform}`);
}

/**
 * The real sign-in that Rome's Claude login runs, from a home that has never
 * signed in: Rome's watcher reads the sign-in link the CLI prints. A CLI that
 * changes the link's shape fails here instead of in the guardian's login
 * dialog. It reaches Anthropic, so it runs only when ROME_CLAUDE_LOGIN_TEST=1:
 * CI sets it when the agent SDK or the image's Claude Code changes version.
 */
describe.skipIf(process.env.ROME_CLAUDE_LOGIN_TEST !== "1")("bundled Claude Code's sign-in", () => {
  it("prints a sign-in link that Rome reads", async () => {
    const home = await mkdtemp(join(tmpdir(), "rome-claude-login-"));
    const { args } = TERMINAL_COMMAND_PRESETS["claude-login"];
    const terminal = pty.spawn(bundledClaude(), args, {
      name: "xterm-256color",
      cols: 80,
      rows: 24,
      cwd: home,
      env: {
        HOME: home,
        PATH: process.env.PATH ?? "",
        TERM: "xterm-256color",
        CLAUDE_CONFIG_DIR: join(home, ".claude"),
      },
    });
    let output = "";
    const read = {} as { resolve(url: string): void; reject(error: Error): void };
    const readUrl = new Promise<string>((resolve, reject) =>
      Object.assign(read, { resolve, reject }),
    );
    const watcher = createClaudeLoginWatcher(
      (event) => {
        if (event.type === "auth_url") read.resolve(event.url);
      },
      (data) => terminal.write(data),
    );
    terminal.onData((data) => {
      output += data;
      watcher.push(data);
    });
    terminal.onExit(({ exitCode }) => read.reject(new Error(`claude exited with ${exitCode}`)));
    const deadline = setTimeout(
      () => read.reject(new Error(`no sign-in link read in ${LINK_DEADLINE_MS / 1000} s`)),
      LINK_DEADLINE_MS,
    );
    try {
      const url = await readUrl.catch((error: Error) => {
        // The query is a sign-in request, so the tail shows the screen without it.
        const screen = stripAnsi(output).replace(/\?\S*/g, "?…").slice(-2_000);
        throw new Error(`${error.message}. Terminal tail:\n${screen}`);
      });
      expect(new URL(url).protocol).toBe("https:");
    } finally {
      clearTimeout(deadline);
      watcher.dispose();
      terminal.kill();
      await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  }, 60_000);
});

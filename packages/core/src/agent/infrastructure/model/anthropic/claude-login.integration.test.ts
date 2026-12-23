import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@rstest/core";
import * as pty from "node-pty";
import { TERMINAL_COMMAND_PRESETS } from "../../../../terminal-server.js";
import { createClaudeLoginWatcher } from "./claude-login-watch.js";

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
 * Run the real sign-in that Rome's Claude login runs until Rome's watcher reads
 * the sign-in link the CLI prints, and return that link.
 */
async function readSignInLink(home: string, cwd: string): Promise<string> {
  const { args } = TERMINAL_COMMAND_PRESETS["claude-login"];
  const terminal = pty.spawn(bundledClaude(), args, {
    name: "xterm-256color",
    cols: 80,
    rows: 24,
    cwd,
    env: {
      HOME: home,
      PATH: process.env.PATH ?? "",
      TERM: "xterm-256color",
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
    },
  });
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
  terminal.onData((data) => watcher.push(data));
  terminal.onExit(({ exitCode }) => read.reject(new Error(`claude exited with ${exitCode}`)));
  const deadline = setTimeout(
    () => read.reject(new Error(`no sign-in link read in ${LINK_DEADLINE_MS / 1000} s`)),
    LINK_DEADLINE_MS,
  );
  try {
    // No terminal transcript: a link Rome cannot read may wrap its token
    // across rows. The watcher's warning logs the link's host and path.
    return await readUrl;
  } finally {
    clearTimeout(deadline);
    watcher.dispose();
    terminal.kill();
  }
}

/**
 * The real sign-in that Rome's Claude login runs: Rome's watcher reads the
 * sign-in link the CLI prints. A CLI that changes the link's shape or the
 * screens before it fails here instead of in the guardian's login dialog. It
 * reaches Anthropic, so it runs only when ROME_CLAUDE_LOGIN_TEST=1: CI sets it
 * when the agent SDK or the image's Claude Code changes version.
 */
describe.skipIf(process.env.ROME_CLAUDE_LOGIN_TEST !== "1")("bundled Claude Code's sign-in", () => {
  it("prints a sign-in link that Rome reads, from a home that never signed in", async () => {
    const home = await mkdtemp(join(tmpdir(), "rome-claude-login-"));
    try {
      const url = await readSignInLink(home, home);
      expect(new URL(url).protocol).toBe("https:");
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  }, 60_000);

  // A login that expired: the CLI finished its first run, so it skips the
  // wizard and first asks whether to trust the login's new, empty folder.
  it("prints a sign-in link that Rome reads, from a home whose login expired", async () => {
    const home = await mkdtemp(join(tmpdir(), "rome-claude-login-"));
    try {
      await mkdir(join(home, ".claude"));
      await writeFile(
        join(home, ".claude", ".claude.json"),
        JSON.stringify({ hasCompletedOnboarding: true, theme: "dark" }),
      );
      const cwd = join(home, "claude-login");
      await mkdir(cwd);
      const url = await readSignInLink(home, cwd);
      expect(new URL(url).protocol).toBe("https:");
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  }, 60_000);
});

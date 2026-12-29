import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import * as pty from "node-pty";
import { z } from "zod";

export const plan = "google-ai-plan";
export const neon = plan + "/gemini-4-neon";
const flags = ["--standalone", "--log-level", "none"];
const account = z.object({
  id: z.literal(plan),
  connections: z
    .array(
      z.object({
        type: z.literal("credential"),
        method: z.literal("oauth"),
        id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
        status: z.unknown().optional(),
      }),
    )
    .min(1),
});

export class PlanError extends Error {}

// CLI diagnostics can contain request data. Only return fixed messages for
// known Google AI Plan failures from this session's terminal event.
function planError(out: string, session: string | undefined) {
  try {
    const event = JSON.parse(out.trimEnd().split("\n").pop() ?? "");
    if (!session || event.sessionID !== session || event.type !== "error") return;
    const message = event.error?.message;
    if (typeof message !== "string") return;
    if (message.startsWith("Your Google AI Ultra plan sign-in expired."))
      return new PlanError(
        "Your Google sign-in expired. Log out of Gemini in Settings, then sign in again.",
      );
    for (const prefix of [
      "You've reached your monthly Google AI Ultra allowance in third-party apps.",
      "Your Google account doesn't have an eligible Google AI Ultra plan.",
      "Gemini API access isn't available in your region.",
      "This model or feature isn't available on the Google AI Ultra plan.",
      "Google is limiting requests right now.",
    ]) {
      if (message.startsWith(prefix)) return new PlanError(prefix);
    }
  } catch {
    return;
  }
}

// Only the official CLI owns the profile, performs OAuth, and talks to Google.
// No project discovery, application plugins, server attach or inherited environment.
export async function googlePlanCli(root: string, binary: string) {
  // OpenCode includes cwd and the temp directory in model instructions.
  // Keep the private profile and its name outside both on the Linux host.
  await mkdir(root, { mode: 0o700, recursive: true });
  if ((await realpath(root)) !== root) throw Error("Invalid OpenCode directory");
  const cwd = await mkdtemp("/tmp/oc-plan-");
  // A remaining account must not become the payer after logout, even on
  // restart. Only a fresh login can release the hold, never an empty listing.
  const cleanup = join(root, "logout-pending");
  const env = {
    TMPDIR: cwd,
    HOME: root,
    PATH: "/nonexistent",
    BROWSER: "/bin/false",
    LANG: "C.UTF-8",
    NO_COLOR: "1",
    XDG_DATA_HOME: join(root, "data"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_STATE_HOME: join(root, "state"),
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_FILEWATCHER_DISABLE: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      automations: false,
      snapshots: false,
      model: neon,
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
      policies: [
        ...[
          "provider.use",
          "tool.use",
          "mcp.use",
          "skill.use",
          "websearch.use",
          "experimental.server.pair",
        ].map((action) => ({ action, resource: "*", effect: "deny" })),
        { action: "provider.use", resource: plan, effect: "allow" },
      ],
      agents: {
        rome: {
          mode: "primary",
          system: "Answer the user in text. No tools are available.",
        },
      },
    }),
  };
  function command(args: string[], signal?: AbortSignal, prompt?: string, dispatch?: () => void) {
    return new Promise<string>((resolve, reject) => {
      const child = execFile(
        binary,
        [...flags, ...args],
        {
          cwd,
          env,
          signal,
          timeout: dispatch ? 3_600_000 : 30_000,
          killSignal: "SIGKILL",
          maxBuffer: 4_000_000,
        },
        (err, out) => {
          if (!err) return resolve(out);
          if (dispatch && err.code === 1 && !err.killed && !err.signal && !signal?.aborted) {
            const failure = planError(out, args[args.indexOf("--session") + 1]);
            if (failure) return reject(failure);
          }
          reject(Error("OpenCode command failed"));
        },
      );
      child.stdin?.on("error", () => reject(Error("OpenCode input failed")));
      child.once("spawn", () => {
        try {
          signal?.throwIfAborted();
          if (dispatch && existsSync(cleanup)) throw Error("Disconnect pending");
          dispatch?.();
          child.stdin?.end(prompt);
        } catch {
          child.kill("SIGKILL");
          reject(Error("OpenCode dispatch refused"));
        }
      });
    });
  }
  if ((await command(["--version"])).trim() !== "opencode v2.6.7")
    throw Error("Unsupported OpenCode version");
  async function list(signal?: AbortSignal) {
    return z
      .array(account)
      .max(1)
      .parse(JSON.parse(await command(["auth", "list", "--format", "json"], signal)));
  }
  return {
    async account(expected?: string, signal?: AbortSignal, freshLogin = false) {
      let entries = await list(signal);
      // 2.6.7 can list before its plugins finish starting, even just after login.
      if (!entries.length) {
        await delay(500, undefined, { signal });
        entries = await list(signal);
      }
      const saved = entries[0]?.connections[0];
      if (!saved) return;
      if ((expected && expected !== saved.id) || entries[0]?.connections.length !== 1) {
        await mkdir(cleanup, { recursive: true, mode: 0o700 });
      } else if (freshLogin && !saved.status && existsSync(cleanup)) {
        signal?.throwIfAborted();
        await rmdir(cleanup);
      }
      const cleanupOnly = existsSync(cleanup);
      const available =
        !cleanupOnly &&
        !saved.status &&
        (
          await command(["models"], signal).catch(() => {
            signal?.throwIfAborted();
            return "";
          })
        )
          .split(/\r?\n/)
          .includes(neon);
      return { id: saved.id, available, cleanupOnly };
    },
    async logout(id: string) {
      await mkdir(cleanup, { recursive: true, mode: 0o700 });
      await command(["auth", "logout", plan, id]);
    },
    async login(signal: AbortSignal) {
      const child = pty.spawn(binary, [...flags, "auth", "login", plan, "--method", "google"], {
        cwd,
        env,
        cols: 4096,
        rows: 40,
        name: "xterm-256color",
      });
      const exit = new Promise<boolean>((resolve) =>
        child.onExit((e) => resolve(e.exitCode === 0 && !e.signal)),
      );
      const cancel = () => child.kill("SIGKILL");
      signal.addEventListener("abort", cancel, { once: true });
      void exit.then(() => signal.removeEventListener("abort", cancel));
      // The browser may return to a different machine. The CLI takes the full
      // localhost URL at its paste prompt. Never replay terminal output.
      let captured = "";
      const start = new Promise<string>((resolve, reject) => {
        const listener = child.onData((chunk) => {
          captured += chunk;
          if (captured.length > 65536) {
            listener.dispose();
            cancel();
            reject(Error("Login unavailable"));
            return;
          }
          const plain = stripVTControlCharacters(captured);
          if (!plain.includes("paste the URL it was redirected to")) return;
          listener.dispose();
          const url = plain.match(
            /https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?[^\s]+/,
          )?.[0];
          captured = "";
          if (!url) {
            cancel();
            reject(Error("No login link"));
            return;
          }
          resolve(url);
        });
      });
      const url = await Promise.race([
        start,
        exit.then(() => {
          throw Error("Login ended");
        }),
      ]);
      const params = new URL(url).searchParams;
      const redirect = params.get("redirect_uri");
      const state = params.get("state");
      return {
        url,
        exit,
        submit(value: unknown) {
          if (
            typeof value !== "string" ||
            !redirect ||
            !/^http:\/\/127\.0\.0\.1:\d+\/oauth2callback$/.test(redirect) ||
            !value.startsWith(redirect + "?") ||
            !/^[!-~]{1,4000}$/.test(value) ||
            signal.aborted
          )
            return false;
          // A rejected paste reopens the CLI prompt instead of exiting.
          const reply = new URL(value).searchParams;
          if (
            !state ||
            reply.get("state") !== state ||
            !(reply.get("code")?.trim() || reply.get("error"))
          )
            return false;
          child.write(value + "\r");
          return true;
        },
      };
    },
    async run(
      id: string,
      text: string,
      resume: boolean,
      signal: AbortSignal,
      dispatch: () => void,
    ) {
      if (resume) {
        const sessions = JSON.parse(
          await command(["session", "list", "--format", "json", "-n", "1000"], signal),
        );
        if (!sessions.some((s: { id: string }) => s.id === id)) throw Error("Session missing");
      }
      signal.throwIfAborted();
      return command(
        [
          "run",
          "--model",
          neon,
          "--agent",
          "rome",
          "--title",
          "Rome",
          "--session",
          id,
          "--format",
          "json",
        ],
        signal,
        text,
        dispatch,
      );
    },
  };
}

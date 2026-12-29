import { randomUUID } from "node:crypto";
import { z } from "zod";
import { openCodeProvider } from "../agent/index.js";
import { neon, type googlePlanCli } from "./google-plan-cli.js";

type Cli = Awaited<ReturnType<typeof googlePlanCli>>;
const count = z.int().nonnegative();
const usage = z.object({
  input: count,
  output: count,
  reasoning: count,
  cache: z.object({ read: count, write: count }),
});

// Nothing is a final reply until the official CLI exits successfully and
// reports one completed step for this session. Never surface raw diagnostics.
export function readReply(stdout: string, id: string) {
  const lines = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const end = lines.at(-1);
  // Retries are diagnostics, not parts. A retry after a partial answer can
  // allocate a new message; never include text from the abandoned attempt.
  const finalID = end?.part?.messageID;
  if (!finalID || end.type !== "step_finish") throw Error("Missing OpenCode result");
  const events = [];
  for (const line of lines) {
    if (line.sessionID !== id) throw Error("Unexpected OpenCode session");
    if (line.type === "retry") {
      events.length = 0;
      continue;
    }
    if (line.part?.sessionID !== id || !["step_start", "text", "step_finish"].includes(line.type))
      throw Error("Unexpected OpenCode response");
    events.push(line);
  }
  // OpenCode emits step_start only once when it retries with the same ID.
  const start =
    events[0]?.type === "step_start"
      ? events.shift()
      : lines.find((e) => e.type === "step_start" && e.part?.messageID === finalID);
  if (!start || start.part.messageID !== finalID) throw Error("Missing OpenCode step");
  const parts = events.slice(0, -1);
  if (
    parts.some(
      (e) => e.type !== "text" || e.part.messageID !== finalID || typeof e.part.text !== "string",
    )
  )
    throw Error("Unexpected OpenCode response");
  const t = usage.parse(end.part.tokens);
  const text = parts.map((e) => e.part.text).join("");
  const complete = end.part.reason === "stop" && !!text.trim();
  const accounting = {
    provider: "opencode",
    model: neon,
    stop: { reason: complete ? ("completed" as const) : ("error" as const) },
    usage: {
      inputTokens: t.input,
      outputTokens: t.output + t.reasoning,
      reasoningTokens: t.reasoning,
      cacheReadTokens: t.cache.read,
      cacheWriteTokens: t.cache.write,
    },
  };
  return { content: complete ? text : "", accounting };
}

export function createGeminiPilot(cli: Cli) {
  const models = new Set<string>();
  let current:
    | {
        id: string;
        revision: string;
        chats: Set<string>;
        clean: Set<string>;
        permits: WeakSet<object>;
        end: AbortController;
      }
    | undefined;
  let attempt: { end: AbortController; login?: Awaited<ReturnType<Cli["login"]>> } | undefined;
  let busy = false;
  function clear() {
    const old = current;
    current = undefined;
    models.clear();
    old?.end.abort();
  }
  function cancel() {
    attempt?.end.abort();
    attempt = undefined;
  }
  async function restore() {
    const account = await cli.account();
    if (account) activate(account);
  }
  function activate(account: { id: string; available: boolean }) {
    current = {
      id: account.id,
      revision: randomUUID(),
      chats: new Set(),
      clean: new Set(),
      permits: new WeakSet(),
      end: new AbortController(),
    };
    if (account.available) models.add(neon);
  }
  const provider = openCodeProvider({
    consumePermit: (permit) => !!permit && current?.permits.delete(permit) === true,
    bindTools:
      () =>
      async ({ model, resume }, use) => {
        const revision = current?.revision;
        if (!revision || model !== neon || !models.has(model)) throw Error("Gemini unavailable");
        const id = resume ?? "ses_" + randomUUID();
        if (!/^ses_[0-9a-f-]{36}$/.test(id)) throw Error("Unknown session");
        if (resume && !current?.clean.has(id)) throw Error("Unconfirmed OpenCode session");
        let started = !!resume;
        await use({
          sessionID: id,
          async run(turn) {
            const owner = current;
            if (owner?.revision !== revision || (started && !owner.clean.has(id)))
              throw Error("Connection changed");
            const signal = AbortSignal.any([owner.end.signal, turn.stop]);
            const account = await cli.account();
            if (!account?.available || account.id !== owner.id || signal.aborted)
              throw Error("Connection unavailable");
            const output = await cli.run(id, turn.text, started, signal, () => {
              signal.throwIfAborted();
              if (started && !owner.clean.delete(id)) throw Error("Unconfirmed OpenCode session");
              turn.onWorkerDispatch?.();
              turn.accepted();
            });
            signal.throwIfAborted();
            const { content, accounting } = readReply(output, id);
            // A spawned process may have exited without reading its input.
            // Only the validated step proves consumption; only success permits resume.
            if (turn.inputId)
              turn.emit({ type: "input_status", inputId: turn.inputId, state: "consumed" });
            started = true;
            if (!content) {
              return { type: "error", error: "Gemini did not complete its reply.", accounting };
            }
            turn.emit({ type: "text", content, turnPhase: "final" });
            owner.clean.add(id);
            return { type: "result", content, reasoningEffort: "default", accounting };
          },
        });
      },
  });
  const connection = {
    status: () => ({ connected: !!current }),
    revision: () => current?.revision,
    admit(id: string, revision: string | undefined) {
      if (!current || revision !== current.revision) return false;
      current.chats.add(id);
      return true;
    },
    permit(id: string) {
      if (!current?.chats.has(id)) return;
      const one = {};
      current.permits.add(one);
      return one;
    },
    cancel,
    async start() {
      if (busy || current) throw Error("Busy");
      cancel();
      const end = new AbortController();
      attempt = { end };
      const timeout = setTimeout(() => end.abort(), 300_000);
      timeout.unref();
      end.signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timeout);
          if (attempt?.end === end) attempt = undefined;
        },
        { once: true },
      );
      try {
        // The CLI may have saved an account just before a browser reload.
        const existing = await cli.account();
        end.signal.throwIfAborted();
        if (existing) {
          activate(existing);
          end.abort();
          return;
        }
        const login = await cli.login(end.signal);
        if (attempt?.end !== end) throw Error("Cancelled");
        attempt.login = login;
        // The browser can reach loopback directly on some installations.
        // A pasted URL is not required for a successful CLI exit.
        void login.exit.then(async (success) => {
          if (!success || busy || end.signal.aborted) return;
          busy = true;
          try {
            await restore();
          } catch {
            // A later start probes the CLI again.
          } finally {
            end.abort();
            busy = false;
          }
        });
        return login.url;
      } catch {
        end.abort();
        throw Error("Login unavailable");
      }
    },
    async connect(value: unknown) {
      const pending = attempt;
      if (busy || current || !pending?.login) return false;
      busy = true;
      try {
        if (!(await pending.login.complete(value)) || pending.end.signal.aborted) return false;
        await restore();
        return !!current;
      } finally {
        pending.end.abort();
        busy = false;
      }
    },
    async disconnect() {
      if (busy || !current) throw Error("Unavailable");
      busy = true;
      const id = current.id;
      clear();
      try {
        await cli.logout(id);
      } finally {
        try {
          await restore();
        } finally {
          busy = false;
        }
      }
      if (current) throw Error("Still connected");
    },
  };
  return {
    models,
    provider,
    connection,
    restore,
    close() {
      cancel();
      clear();
    },
  };
}

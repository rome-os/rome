import { randomUUID } from "node:crypto";
import { z } from "zod";
import { openCodeProvider } from "../agent/index.js";
import { neon, PlanError, type googlePlanCli } from "./google-plan-cli.js";

type Account = { id: string; available: boolean; cleanupOnly?: boolean };
type Cli = Omit<Awaited<ReturnType<typeof googlePlanCli>>, "account"> & {
  account(expected?: string, signal?: AbortSignal): Promise<Account | undefined>;
};
const count = z.int().nonnegative();
const usage = z.object({
  input: count,
  output: count,
  reasoning: count,
  cache: z.object({ read: count, write: count }),
});

// A retry replaces unfinished text. A continuation after length or an empty
// answer appends to completed steps, each with its own usage receipt.
export function readReply(stdout: string, id: string) {
  const totals = {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  let active: string | undefined;
  let retried = false;
  let draft = "";
  let text = "";
  let complete = false;
  let finished = false;
  for (const raw of stdout.trim().split("\n")) {
    const { type, sessionID, part } = JSON.parse(raw);
    if (sessionID !== id || complete) throw Error("Unexpected OpenCode session");
    finished = false;
    if (type === "retry") {
      retried = true;
      draft = "";
      continue;
    }
    if (part?.sessionID !== id || !part.messageID) throw Error("Invalid OpenCode part");
    if (type === "step_start" && (!active || retried)) {
      active = part.messageID;
      retried = false;
      continue;
    }
    // When a retry keeps the message ID the CLI does not repeat step_start.
    if (active !== part.messageID) throw Error("Missing OpenCode step");
    retried = false;
    if (type === "text" && typeof part.text === "string") {
      draft += part.text;
      continue;
    }
    if (type !== "step_finish") throw Error("Unexpected OpenCode response");
    const t = usage.parse(part.tokens);
    totals.inputTokens += t.input;
    totals.outputTokens += t.output + t.reasoning;
    totals.reasoningTokens += t.reasoning;
    totals.cacheReadTokens += t.cache.read;
    totals.cacheWriteTokens += t.cache.write;
    text += draft;
    complete = part.reason === "stop" && !!draft.trim();
    finished = true;
    active = undefined;
    draft = "";
    if (!["length", "stop"].includes(part.reason))
      return {
        content: "",
        accounting: {
          provider: "opencode",
          model: neon,
          stop: { reason: "error" as const },
          usage: totals,
        },
      };
  }
  if (!finished) throw Error("Missing OpenCode result");
  return {
    content: complete ? text : "",
    accounting: {
      provider: "opencode",
      model: neon,
      stop: { reason: complete ? ("completed" as const) : ("error" as const) },
      usage: totals,
    },
  };
}

export function createGeminiPilot(cli: Cli) {
  const models = new Set<string>();
  let current:
    | {
        id: string;
        revision: string;
        cleanupOnly: boolean;
        chats: Set<string>;
        clean: Set<string>;
        permits: WeakSet<object>;
        end: AbortController;
      }
    | undefined;
  let attempt:
    | { id: string; end: AbortController; login?: Awaited<ReturnType<Cli["login"]>> }
    | undefined;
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
  function activate(account: Account) {
    current = {
      id: account.id,
      revision: randomUUID(),
      cleanupOnly: !!account.cleanupOnly,
      chats: new Set(),
      clean: new Set(),
      permits: new WeakSet(),
      end: new AbortController(),
    };
    if (account.available && !account.cleanupOnly) models.add(neon);
  }
  async function probe(owner: NonNullable<typeof current>, signal?: AbortSignal) {
    const account = await cli.account(owner.id, signal);
    if (owner !== current || busy) return;
    if (!account) return clear();
    if (account.id !== owner.id || account.cleanupOnly) {
      clear();
      activate({ ...account, cleanupOnly: true });
    } else if (account.available && !owner.cleanupOnly) models.add(neon);
    else models.delete(neon);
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
            await probe(owner, signal);
            const check = () => {
              signal.throwIfAborted();
              if (owner !== current || owner.cleanupOnly || !models.has(neon))
                throw Error("Connection unavailable");
            };
            check();
            let output: string;
            try {
              output = await cli.run(id, turn.text, started, signal, () => {
                check();
                if (started && !owner.clean.delete(id)) throw Error("Unconfirmed OpenCode session");
                turn.onWorkerDispatch?.();
                turn.accepted();
              });
            } catch (error) {
              if (!(error instanceof PlanError) || signal.aborted) throw error;
              started = true;
              return { type: "error", error: error.message };
            }
            signal.throwIfAborted();
            const { content, accounting } = readReply(output, id);
            // A spawned process may have exited without reading its input.
            // Only the validated step proves consumption; only success permits resume.
            if (turn.inputId)
              turn.emit({ type: "input_status", inputId: turn.inputId, state: "consumed" });
            started = true;
            if (!content) {
              return {
                type: "error",
                error: "Gemini could not finish this reply. Start a new chat to continue.",
                accounting,
              };
            }
            turn.emit({ type: "text", content, turnPhase: "final" });
            owner.clean.add(id);
            return { type: "result", content, reasoningEffort: "default", accounting };
          },
        });
      },
  });
  const connection = {
    status: () => ({
      connected: !!current,
      pending: !!attempt,
      cleanupOnly: current?.cleanupOnly,
      revision: current?.revision,
    }),
    async refresh() {
      const owner = current;
      if (!owner || busy) return;
      await probe(owner);
    },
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
    cancel(id: string) {
      if (!attempt || attempt.id !== id || busy) return false;
      cancel();
      return true;
    },
    async start() {
      if (busy || current) throw Error("Busy");
      cancel();
      const end = new AbortController();
      const id = randomUUID();
      attempt = { end, id };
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
        const existing = await cli.account(undefined, end.signal);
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
          if (busy || end.signal.aborted) return;
          if (!success) {
            end.abort();
            return;
          }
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
        return { url: login.url, attemptId: id };
      } catch {
        end.abort();
        throw Error("Login unavailable");
      }
    },
    async connect(value: unknown, id: string) {
      const pending = attempt;
      if (busy || current || !pending?.login || pending.id !== id) return false;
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
    async disconnect(revision: string | undefined) {
      if (busy || !current || revision !== current.revision) throw Error("Unavailable");
      busy = true;
      const id = current.id;
      // Revoke dispatch immediately. Keep the logout action available until
      // the CLI confirms that the dedicated profile contains no login.
      models.clear();
      current.cleanupOnly = true;
      current.chats.clear();
      current.permits = new WeakSet();
      current.end.abort();
      try {
        try {
          await cli.logout(id);
        } finally {
          const remaining = await cli.account();
          clear();
          if (remaining) activate({ ...remaining, cleanupOnly: true });
        }
      } finally {
        busy = false;
      }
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

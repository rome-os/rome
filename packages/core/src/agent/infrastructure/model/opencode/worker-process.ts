import { fork } from "node:child_process";
import { on } from "node:events";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { type ThreadRequest, withOpenCodeThread } from "./thread-store.js";

export interface ToolDefinition {
  name: string;
  description: string;
  input: Record<string, unknown>;
}

export interface OpenCodeProcess {
  usedIDs?: Set<string>;
  sessionID: string;
  signal: AbortSignal;
  send(message: object, onDispatch?: () => void): Promise<void>;
  next(): Promise<unknown>;
}

/**
 * Only the adapter supplies the installed entry point. Resolve the callback
 * with "settled" once the last input and its effects are accounted for. A
 * caller abandoning the entire session aborts it, not just the active turn.
 */
export async function runOpenCodeProcess(
  request: ThreadRequest & {
    entry: string;
    system: string;
    signal: AbortSignal;
    tools?: readonly ToolDefinition[];
  },
  interact: (worker: OpenCodeProcess) => Promise<"settled">,
): Promise<void> {
  request = { ...request };
  request.signal.throwIfAborted();
  if (!isAbsolute(request.entry)) throw new Error("Expected an absolute worker entry");
  await withOpenCodeThread(request, async (thread) => {
    request.signal.throwIfAborted();
    const child = fork(request.entry, [], {
      cwd: thread.home,
      execArgv: [],
      env: { HOME: thread.home, PATH: process.env.PATH },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const lifetime = new AbortController();
    const stop = () => {
      lifetime.abort();
      child.kill("SIGKILL");
    };
    child.once("disconnect", stop);
    const exit = new Promise<number | null>((resolve) =>
      child.once("close", (code) => {
        lifetime.abort();
        resolve(code);
      }),
    );
    const messages = on(child, "message", { close: ["close"] });
    const next = async () => {
      const item = await messages.next();
      if (item.done) throw new Error("OpenCode worker stopped");
      return item.value[0] as unknown;
    };
    const send = (message: object, onDispatch?: () => void) =>
      new Promise<void>((resolve, reject) => {
        if (!child.connected || lifetime.signal.aborted)
          throw new Error("OpenCode worker unavailable");
        // Once IPC is attempted even an error cannot prove the child saw nothing.
        onDispatch?.();
        child.send(message, (err: Error | null) => (err ? reject(err) : resolve()));
      });
    request.signal.addEventListener("abort", stop, { once: true });
    let deadline = setTimeout(stop, 60000);
    try {
      await send({
        type: "open",
        sessionID: thread.sessionID,
        resume: thread.resume,
        model: request.model,
        system: request.system,
        tools: request.tools,
      });
      const ready = z
        .strictObject({
          type: z.literal("ready"),
          sessionID: z.literal(thread.sessionID),
          usedIDs: z.array(z.string().min(1).max(256)).optional(),
        })
        .safeParse(await next());
      if (!ready.success || Boolean(request.tools?.length) !== (ready.data.usedIDs !== undefined))
        throw new Error("Invalid OpenCode worker startup");
      clearTimeout(deadline);
      const outcome = await Promise.race([
        interact({
          sessionID: thread.sessionID,
          usedIDs: new Set(ready.data.usedIDs),
          signal: lifetime.signal,
          send,
          next,
        }),
        exit.then(() => {
          throw new Error("OpenCode worker stopped");
        }),
      ]);
      request.signal.throwIfAborted();
      if (outcome !== "settled") throw new Error("Unsettled OpenCode session");
      deadline = setTimeout(stop, 10000);
      child.off("disconnect", stop);
      await send({ type: "close" });
      z.strictObject({ type: z.literal("closed") }).parse(await next());
      const exitCode = await exit;
      if (!(await messages.next()).done)
        throw new Error("Unexpected message after OpenCode shutdown");
      request.signal.throwIfAborted();
      return { exitCode, closed: true, settled: true };
    } finally {
      clearTimeout(deadline);
      request.signal.removeEventListener("abort", stop);
      if (child.exitCode === null && child.signalCode === null) stop();
      await exit;
      await messages.return?.();
    }
  });
}

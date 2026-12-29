import type { AgentAccounting } from "@rome-os/app-runtime";
import { createLogger } from "../../../../logger.js";
import { openCodeCandidate } from "@rome/api-types/models";
import type { ModelProvider, ModelSession, ModelSessionEvent } from "../../../domain/model-port.js";
import { ROME_TOOL_GROUPS, type RomeTools } from "../../../domain/rome-tools.js";
import { AsyncMessageQueue } from "../anthropic/async-message-queue.js";

const log = createLogger("opencode-provider");

interface Turn {
  checkpoint?(accounting: AgentAccounting): void;
  onWorkerDispatch?(): void;
  inputId?: string;
  text: string;
  stop: AbortSignal;
  accepted(): void;
  emit(event: ModelSessionEvent): void;
}

interface Thread {
  sessionID: string;
  run(turn: Turn): Promise<Extract<ModelSessionEvent, { type: "result" | "error" }>>;
}

/** Owns a single worker on a bound route. Losing the worker rejects even when idle. */
export type OpenCodeDriver = (
  request: { model: string; system: string; workingDir: string; resume?: string },
  use: (thread: Thread) => Promise<"settled">,
) => Promise<void>;

interface Pending {
  onWorkerDispatch?(): void;
  inputId?: string;
  text: string;
  stop: AbortController;
  accepted: boolean;
  draft?: boolean;
  checkpoint?: AgentAccounting;
  resolve(): void;
  reject(error: Error): void;
}

/** A text driver cannot silently drop a tool surface. Bind the live callbacks
 * in the parent, once per session, never in shared provider state. */
export function openCodeProvider(
  source:
    | OpenCodeDriver
    | {
        consumePermit?(permit: object | undefined): boolean;
        bindTools(tools: RomeTools): OpenCodeDriver;
      },
): ModelProvider {
  return {
    id: "opencode",
    builtinTools: new Set(),
    async openSession({ config, tools, thread }) {
      const { model, workingDir, systemPrompt: system } = config;
      if (!openCodeCandidate("opencode/" + model)) throw new Error("Unknown OpenCode model");
      if (
        !workingDir ||
        !system ||
        system.length > 1_000_000 ||
        thread.kind === "branch" ||
        config.builtinTools.length ||
        config.outputSchema ||
        config.reasoningEffort ||
        Object.keys(config.externalMcpServers ?? {}).length ||
        (typeof source === "function" &&
          ROME_TOOL_GROUPS.some((group) => tools.listTools(group).length))
      )
        throw new Error("Unsupported OpenCode session");
      const resume = thread.kind === "resume" ? thread.modelThreadId : undefined;
      const events = new AsyncMessageQueue<ModelSessionEvent>();
      const inbox = new AsyncMessageQueue<Pending>();
      let pending: Pending | undefined;
      let closed = false;
      let lifetime: Promise<void>;
      function close() {
        if (closed) return;
        closed = true;
        pending?.stop.abort();
        inbox.end();
      }
      const session = (modelThreadId: string): ModelSession => ({
        providerId: "opencode",
        model,
        modelThreadId,
        events: events.iter(),
        // A failed owner is not authority to replace its thread. End the
        // stream and reject sends; never advertise needsNewThread.
        async sendUserInput(input) {
          if (closed || pending) throw new Error("OpenCode session is closed or busy");
          if (
            !input.text ||
            input.text.length > 1_000_000 ||
            input.images?.length ||
            input.injectedToolResult ||
            input.reasoningEffort
          )
            throw new Error("Unsupported OpenCode input");
          if (
            typeof source !== "function" &&
            source.consumePermit &&
            !source.consumePermit(input.openCodePermit)
          )
            throw new Error("OpenCode requires a new authorized web message");
          await new Promise<void>((resolve, reject) => {
            pending = {
              onWorkerDispatch: input.onWorkerDispatch,
              text: input.text,
              inputId: input.inputId,
              stop: new AbortController(),
              accepted: false,
              resolve,
              reject,
            };
            inbox.push(pending);
          });
        },
        async interrupt() {
          pending?.stop.abort();
        },
        async close() {
          close();
          await lifetime;
        },
      });
      return new Promise<ModelSession>((resolve, reject) => {
        lifetime = Promise.resolve()
          .then(() => {
            const driver = typeof source === "function" ? source : source.bindTools(tools);
            return driver({ model, system, workingDir, resume }, async (worker) => {
              if (!worker.sessionID || (resume !== undefined && worker.sessionID !== resume))
                throw new Error("OpenCode thread mismatch");
              resolve(session(worker.sessionID));
              for await (const item of inbox.iter()) {
                if (closed || item !== pending) break;
                const terminal = await worker.run({
                  onWorkerDispatch: item.onWorkerDispatch,
                  inputId: item.inputId,
                  text: item.text,
                  stop: item.stop.signal,
                  accepted() {
                    if (item !== pending || item.accepted)
                      throw new Error("Unexpected OpenCode acknowledgement");
                    item.accepted = true;
                    item.resolve();
                  },
                  checkpoint(accounting) {
                    if (item === pending && item.accepted) item.checkpoint = accounting;
                  },
                  emit(event) {
                    if (
                      item !== pending ||
                      !item.accepted ||
                      event.type === "result" ||
                      event.type === "error"
                    )
                      throw new Error("Unexpected OpenCode event");
                    if (event.type === "text_delta") item.draft = true;
                    if (event.type === "text") item.draft = false;
                    events.push(event);
                  },
                });
                if (!item.accepted || item !== pending)
                  throw new Error("Unconfirmed OpenCode input");
                pending = undefined;
                events.push(terminal);
              }
              return "settled";
            });
          })
          .then(() => {
            if (!closed || pending) throw new Error("Unexpected OpenCode exit");
          })
          .catch(() => {
            // Never log raw driver errors: they can contain upstream request data.
            log.warn("opencode.driver_stopped", {
              usage: pending?.checkpoint ? "confirmed_receipts" : "unknown",
              phase: closed
                ? "closing"
                : pending?.accepted
                  ? "running"
                  : pending
                    ? "sending"
                    : "opening_or_idle",
            });
            close();
            const error = new Error(
              "OpenCode session stopped unexpectedly. Start a new chat to continue.",
            );
            reject(error);
            // Before acceptance the run already turns a rejected send into its terminal.
            if (pending?.accepted) {
              if (pending.draft)
                events.push({ type: "text", content: "", turnPhase: "commentary" });
              events.push({
                type: "error",
                error: error.message,
                ...(pending.checkpoint ? { accounting: pending.checkpoint } : {}),
              });
            } else pending?.reject(error);
            pending = undefined;
          })
          .finally(() => events.end());
      });
    },
  };
}

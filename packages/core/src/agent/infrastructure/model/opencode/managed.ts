import { isDeepStrictEqual } from "node:util";
import type { ModelProvider } from "../../../domain/model-port.js";
import type { RomeToolGroup } from "../../../domain/rome-tools.js";
import { openCodeProvider } from "./provider.js";
import { openCodeToolGrant, openCodeToolCatalog } from "./tool-grant.js";
import { type OpenCodeStream, runOpenCodeTurn } from "./turn.js";
import { runOpenCodeProcess } from "./worker-process.js";

interface Route {
  model: string;
  /** Opaque account and payer revision. Never a credential. */
  billingScope: string;
  /** The caller owns model verification, cancellation and accounting. */
  stream: OpenCodeStream;
}

interface Options {
  consumePermit?(permit: object | undefined): boolean;
  root: string;
  entry: string;
  signal: AbortSignal;
  route(model: string): Route | undefined;
  allowed(group: RomeToolGroup, name: string): boolean;
}

/** Construct only with a trusted worker path, a private profile root and an explicit route.
 * This does not register the provider or read a login. */
export function createManagedOpenCodeProvider(options: Options): ModelProvider {
  return openCodeProvider({
    consumePermit: options.consumePermit,
    bindTools(tools) {
      return async (request, use) => {
        const { model, system } = request;
        const billingScope = options.route(model)?.billingScope;
        function current() {
          options.signal.throwIfAborted();
          const route = options.route(model);
          if (!billingScope || route?.model !== model || route.billingScope !== billingScope)
            throw new Error("OpenCode route unavailable");
          return route;
        }
        const route = current();
        const allowed = (group: RomeToolGroup, name: string) => {
          current();
          return options.allowed(group, name);
        };
        const catalog = openCodeToolCatalog({
          tools,
          allowed,
          signal: options.signal,
        }).definitions;
        await runOpenCodeProcess(
          {
            ...request,
            entry: options.entry,
            root: options.root,
            billingScope: route.billingScope,
            signal: options.signal,
            tools: catalog,
          },
          async (worker) => {
            // Only a refusal before the prompt crosses IPC permits a clean shutdown.
            // All later failures must leave the thread quarantined.
            const refused = new Error("OpenCode route or tools changed");
            try {
              current();
            } catch {
              return "settled";
            }
            if (!worker.usedIDs) throw new Error("Missing OpenCode call history");
            const usedIDs = worker.usedIDs;
            return use({
              sessionID: worker.sessionID,
              run(turn) {
                return runOpenCodeTurn(worker, {
                  ...turn,
                  model,
                  system,
                  grant(inputID, signal) {
                    try {
                      current();
                      const grant = openCodeToolGrant({
                        sessionID: worker.sessionID,
                        inputID,
                        signal,
                        usedIDs,
                        tools,
                        allowed,
                      });
                      if (isDeepStrictEqual(grant.definitions, catalog)) return grant;
                    } catch {
                      throw refused;
                    }
                    throw refused;
                  },
                  stream: (body, signal) => current().stream(body, signal),
                });
              },
            }).catch((error) => {
              if (error !== refused) throw error;
              return "settled" as const;
            });
          },
        );
      };
    },
  });
}

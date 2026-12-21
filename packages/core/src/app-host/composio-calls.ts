import { z } from "zod";
import type { ActionRegistry, ActionResult } from "../apps/actions/types.js";
import { actionExecutionContext } from "../apps/actions/context.js";
import { callMain } from "../apps/actions/worker-rpc-client.js";
import type { WorkerRpcHandler } from "../apps/actions/worker-rpc.js";
import { parseWorkerCallParams } from "../lib/worker-call-params.js";
import { COMPOSIO_ACTION, registerComposioActionProxy } from "../connections/composio/actions.js";

const METHOD = "composio.call";
const paramsSchema = z.object({ args: z.record(z.string(), z.unknown()) }).strict();

type Call = (
  method: string,
  params: unknown,
  options?: { timeoutMs: number },
) => Promise<ActionResult>;

/** The Connector's actions run in workers, and only main reaches Rome Cloud's
 *  Composio gateway, so a worker hands each call to main. */
export function registerComposioActionProxies(
  actions: Pick<ActionRegistry, "register">,
  call: Call = callMain,
): void {
  registerComposioActionProxy(actions, (args) => call(METHOD, { args }, { timeoutMs: 125_000 }));
}

/** Main's side: run the real action for a worker's call made from that action. */
export function composioWorkerCalls(
  actions: Pick<ActionRegistry, "get">,
): Record<string, WorkerRpcHandler> {
  return {
    [METHOD]: async (params, caller) => {
      const { args } = parseWorkerCallParams(METHOD, paramsSchema, params);
      if (caller?.callerActionName !== COMPOSIO_ACTION) {
        return { status: "error", error: "Composio calls require the native action context." };
      }
      const action = actions.get(COMPOSIO_ACTION);
      if (!action) return { status: "error", error: "Composio service unavailable." };
      // The worker checked the caller. Main handles its call outside any
      // action, whatever action context this channel was opened under.
      return actionExecutionContext.exit(() => action.execute(args));
    },
  };
}

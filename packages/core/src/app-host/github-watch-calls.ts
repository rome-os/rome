import { z } from "zod";
import type { ActionRegistry, ActionResult } from "../apps/actions/types.js";
import { callMain, isTransportUncertain } from "../apps/actions/worker-rpc-client.js";
import type { WorkerRpcHandler } from "../apps/actions/worker-rpc.js";
import { parseWorkerCallParams } from "../lib/worker-call-params.js";
import {
  GITHUB_SUBSCRIBE_ACTION,
  GITHUB_UNSUBSCRIBE_ACTION,
  registerGithubWatchActions,
} from "../connections/github/watch-actions.js";

const METHOD = "githubWatch.execute";
const paramsSchema = z
  .object({
    name: z.enum([GITHUB_SUBSCRIBE_ACTION, GITHUB_UNSUBSCRIBE_ACTION]),
    args: z.record(z.string(), z.unknown()),
  })
  .strict();

/** A change waits its turn, then lists, writes and deletes webhooks one call at a time. */
const TIMEOUT_MS = 3 * 60_000;

type Call = (
  method: string,
  params: unknown,
  options?: { timeoutMs: number },
) => Promise<ActionResult>;

/** The Connector's actions run in workers, and only main holds the GitHub
 *  connection, the secret and the turns, so a worker hands each call to main. */
export function registerGithubWatchActionProxies(
  actions: Pick<ActionRegistry, "register">,
  call: Call = callMain,
): void {
  registerGithubWatchActions(actions, async (name, args) => {
    try {
      return await call(METHOD, { name, args }, { timeoutMs: TIMEOUT_MS });
    } catch (error) {
      if (!isTransportUncertain(error)) throw error;
      return {
        status: "error",
        error: `${name} did not answer in time. Whether the subscription changed is unknown: try again.`,
      };
    }
  });
}

/** Main's side: run the real action for a worker's call made from that action. */
export function githubWatchWorkerCalls(
  actions: Pick<ActionRegistry, "get">,
): Record<string, WorkerRpcHandler> {
  return {
    [METHOD]: async (params, caller) => {
      const { name, args } = parseWorkerCallParams(METHOD, paramsSchema, params);
      if (caller?.callerActionName !== name)
        return { status: "error", error: `${name} can only be called from its own action.` };
      const action = actions.get(name);
      if (!action) return { status: "error", error: `${name} is unavailable.` };
      return action.execute(args);
    },
  };
}

import { z } from "zod";
import type { ActionRegistry, ActionResult } from "../apps/actions/types.js";
import { callMain } from "../apps/actions/worker-rpc-client.js";
import type { WorkerRpcHandler } from "../apps/actions/worker-rpc.js";
import { parseWorkerCallParams } from "../lib/worker-call-params.js";
import {
  GITHUB_APP_WATCH_ACTION,
  registerGithubAppActionProxy,
} from "../connections/github-app/actions.js";

const METHOD = "githubApp.watch";
const paramsSchema = z.object({ args: z.record(z.string(), z.unknown()) }).strict();

type Call = (
  method: string,
  params: unknown,
  options?: { timeoutMs: number },
) => Promise<ActionResult>;

/** The connector's actions run in workers, and only main holds the GitHub
 *  connection and the kept watches, so a worker hands each call to main. */
export function registerGithubAppActionProxies(
  actions: Pick<ActionRegistry, "register">,
  call: Call = callMain,
): void {
  registerGithubAppActionProxy(actions, (args) => call(METHOD, { args }, { timeoutMs: 65_000 }));
}

/** Main's side: run the real action for a worker's call made from that action. */
export function githubAppWorkerCalls(
  actions: Pick<ActionRegistry, "get">,
): Record<string, WorkerRpcHandler> {
  return {
    [METHOD]: async (params, caller) => {
      const { args } = parseWorkerCallParams(METHOD, paramsSchema, params);
      if (caller?.callerActionName !== GITHUB_APP_WATCH_ACTION) {
        return { status: "error", error: "GitHub App calls require the native action context." };
      }
      const action = actions.get(GITHUB_APP_WATCH_ACTION);
      if (!action) return { status: "error", error: "GitHub App service unavailable." };
      return action.execute(args);
    },
  };
}

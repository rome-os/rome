import { z } from "zod";
import type { ActionRegistry, ActionResult } from "../apps/actions/types.js";
import { callMain } from "../apps/actions/worker-rpc-client.js";
import type { WorkerRpcHandler } from "../apps/actions/worker-rpc.js";
import { parseWorkerCallParams } from "../lib/worker-call-params.js";
import { withForwardedApprovalId } from "../connections/approved-send.js";
import {
  NOTION_CALL_ACTION,
  NOTION_WRITE_ACTION,
  registerNotionActions,
} from "../connections/notion/actions.js";

const METHOD = "notion.execute";
const paramsSchema = z
  .object({
    name: z.enum([NOTION_CALL_ACTION, NOTION_WRITE_ACTION]),
    args: z.record(z.string(), z.unknown()),
    approvalId: z.string().min(1).optional(),
  })
  .strict();

type Call = (
  method: string,
  params: unknown,
  options?: { timeoutMs: number },
) => Promise<ActionResult>;

/** Workers share the native Notion action contracts and approval gate, but never the Notion credential. */
export function registerNotionActionProxies(
  actions: Pick<ActionRegistry, "register">,
  call: Call = callMain,
): void {
  registerNotionActions(actions, undefined, {
    // An approved write reads Notion before it changes it: two 30-second requests.
    forward: (name, args, approvalId) =>
      call(METHOD, { name, args, ...(approvalId ? { approvalId } : {}) }, { timeoutMs: 65_000 }),
  });
}

/** Only a native Notion action's body reaches the credential-bearing main implementation. */
export function notionWorkerCalls(
  actions: Pick<ActionRegistry, "get">,
): Record<string, WorkerRpcHandler> {
  return {
    [METHOD]: async (params, caller) => {
      const { name, args, approvalId } = parseWorkerCallParams(METHOD, paramsSchema, params);
      // Caller metadata is only a routing check. Main independently claims
      // the exact resolved approval before a write, even if a worker forges it.
      if (caller?.callerActionName !== name) {
        return { status: "error", error: "Notion calls require the native Notion action context." };
      }
      const action = actions.get(name);
      if (!action) return { status: "error", error: "Notion service unavailable." };
      return withForwardedApprovalId(approvalId, () => action.execute(args));
    },
  };
}

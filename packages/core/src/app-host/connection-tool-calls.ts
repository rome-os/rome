import { registerSourceRecordActions } from "../source-records/index.js";
import { z } from "zod";
import type { ActionRegistry, ActionResult } from "../apps/actions/types.js";
import { callMain, isTransportUncertain } from "../apps/actions/worker-rpc-client.js";
import type { WorkerRpcHandler } from "../apps/actions/worker-rpc.js";
import { parseWorkerCallParams } from "../lib/worker-call-params.js";
import { withForwardedApprovalId } from "../connections/approved-send.js";
import { GMAIL_SEND_ACTION } from "../connections/gmail/actions.js";
import { GMAIL_UPLOAD_TIMEOUT_MS } from "../connections/gmail/attachments.js";
import { GMAIL_WATCH_ACTION, registerGmailWatchActionProxy } from "../connections/gmail/watch.js";
import {
  OUTLOOK_WATCH_ACTION,
  registerOutlookWatchActionProxy,
} from "../connections/outlook/watch.js";
import { PULL_ACTIONS, registerPullActions } from "../connections/pull-actions.js";
import { SERVICE_TOOLS } from "../connections/service-tools.js";
import { registerConnectionTools } from "../connections/tool.js";

const METHOD = "connectionTool.execute";
const paramsSchema = z
  .object({
    name: z.enum([
      ...SERVICE_TOOLS.map((tool) => tool.name),
      "core:source_records_query",
      "core:source_record_detail",
      ...PULL_ACTIONS,
      GMAIL_WATCH_ACTION,
      OUTLOOK_WATCH_ACTION,
    ]),
    args: z.record(z.string(), z.unknown()),
    approvalId: z.string().min(1).optional(),
  })
  .strict();

type Call = (
  method: string,
  params: unknown,
  options?: { timeoutMs: number },
) => Promise<ActionResult>;

/** Workers share the tools' contracts and approval gate, but never the credentials. */
export function registerConnectionToolProxies(
  actions: Pick<ActionRegistry, "register">,
  call: Call = callMain,
): void {
  const forward = async (name: string, args: Record<string, unknown>, approvalId?: string) => {
    try {
      return await call(
        METHOD,
        { name, args, ...(approvalId ? { approvalId } : {}) },
        {
          // A tool may read before it writes: two 30-second requests. A Gmail
          // upload also needs its profile read and file checks before it starts.
          timeoutMs:
            name === GMAIL_SEND_ACTION && Array.isArray(args.attachments)
              ? GMAIL_UPLOAD_TIMEOUT_MS + 45_000
              : 65_000,
        },
      );
    } catch (error) {
      // An answer, not a throw: a routine runs a throw again, and main may have
      // made the change already.
      if (!isTransportUncertain(error)) throw error;
      return {
        status: "error" as const,
        error: `${name} did not answer in time. A change's outcome is unknown: check the service before retrying.`,
      };
    }
  };
  registerConnectionTools(actions, SERVICE_TOOLS, undefined, { forward });
  registerSourceRecordActions(actions, undefined, undefined, forward);
  registerPullActions(actions, undefined, forward);
  registerGmailWatchActionProxy(actions, (args) => forward(GMAIL_WATCH_ACTION, args));
  registerOutlookWatchActionProxy(actions, (args) => forward(OUTLOOK_WATCH_ACTION, args));
}

/** Only an action's own body reaches its credential-bearing main implementation. */
export function connectionToolWorkerCalls(
  actions: Pick<ActionRegistry, "get">,
): Record<string, WorkerRpcHandler> {
  return {
    [METHOD]: async (params, caller) => {
      const { name, args, approvalId } = parseWorkerCallParams(METHOD, paramsSchema, params);
      // Caller metadata is only a routing check. Main independently claims
      // the exact resolved approval, even if a worker forges it.
      if (caller?.callerActionName !== name) {
        return { status: "error", error: `${name} can only be called from its own action.` };
      }
      const action = actions.get(name);
      if (!action) return { status: "error", error: `${name} is unavailable.` };
      return withForwardedApprovalId(approvalId, () => action.execute(args));
    },
  };
}

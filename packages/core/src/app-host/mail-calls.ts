import { registerSourceRecordActions } from "../source-records/index.js";
import { z } from "zod";
import type { ActionRegistry, ActionResult } from "../apps/actions/types.js";
import { callMain } from "../apps/actions/worker-rpc-client.js";
import type { WorkerRpcHandler } from "../apps/actions/worker-rpc.js";
import { parseWorkerCallParams } from "../lib/worker-call-params.js";
import { withForwardedApprovalId } from "../connections/approved-send.js";
import {
  GMAIL_DOWNLOAD_ACTION,
  GMAIL_READ_ACTION,
  GMAIL_SEND_ACTION,
  registerGmailActions,
} from "../connections/gmail/actions.js";
import { GMAIL_UPLOAD_TIMEOUT_MS } from "../connections/gmail/attachments.js";
import { GMAIL_WATCH_ACTION, registerGmailWatchActionProxy } from "../connections/gmail/watch.js";
import {
  OUTLOOK_READ_ACTION,
  OUTLOOK_SEND_ACTION,
  registerOutlookActions,
} from "../connections/outlook/actions.js";
import {
  OUTLOOK_WATCH_ACTION,
  registerOutlookWatchActionProxy,
} from "../connections/outlook/watch.js";

const METHOD = "mail.execute";
const paramsSchema = z
  .object({
    name: z.enum([
      GMAIL_DOWNLOAD_ACTION,
      GMAIL_READ_ACTION,
      "core:source_records_query",
      "core:source_record_detail",
      GMAIL_SEND_ACTION,
      GMAIL_WATCH_ACTION,
      OUTLOOK_READ_ACTION,
      OUTLOOK_SEND_ACTION,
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

/** Workers share the native mail action contracts and approval gate, but never the mail credentials. */
export function registerMailActionProxies(
  actions: Pick<ActionRegistry, "register">,
  call: Call = callMain,
): void {
  const options = {
    forward: (name: string, args: Record<string, unknown>, approvalId?: string) =>
      call(
        METHOD,
        { name, args, ...(approvalId ? { approvalId } : {}) },
        {
          // Allow for the profile read and file checks before the upload starts.
          timeoutMs:
            name === GMAIL_SEND_ACTION && Array.isArray(args.attachments)
              ? GMAIL_UPLOAD_TIMEOUT_MS + 45_000
              : 65_000,
        },
      ),
  };
  registerSourceRecordActions(actions, undefined, undefined, options.forward);
  registerGmailActions(actions, undefined, options);
  registerGmailWatchActionProxy(actions, (args) =>
    call(METHOD, { name: GMAIL_WATCH_ACTION, args }, { timeoutMs: 65_000 }),
  );
  registerOutlookActions(actions, undefined, options);
  registerOutlookWatchActionProxy(actions, (args) =>
    call(METHOD, { name: OUTLOOK_WATCH_ACTION, args }, { timeoutMs: 65_000 }),
  );
}

/** Only a native mail action's body reaches the credential-bearing main implementation. */
export function mailWorkerCalls(
  actions: Pick<ActionRegistry, "get">,
): Record<string, WorkerRpcHandler> {
  return {
    [METHOD]: async (params, caller) => {
      const { name, args, approvalId } = parseWorkerCallParams(METHOD, paramsSchema, params);
      // Caller metadata is only a routing check. Main independently claims
      // the exact resolved approval before a send, even if a worker forges it.
      if (caller?.callerActionName !== name) {
        return { status: "error", error: "Mail calls require the native mail action context." };
      }
      const action = actions.get(name);
      if (!action) return { status: "error", error: "Mail service unavailable." };
      return withForwardedApprovalId(approvalId, () => action.execute(args));
    },
  };
}

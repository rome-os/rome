import { z } from "zod";
import {
  type AccountAction,
  type Action,
  type ActionRegistry,
  type ActionResult,
  onAccount,
  type PreviewPayload,
  withApprovalPerCall,
} from "../apps/actions/types.js";
import { actionExecutionContext } from "../apps/actions/context.js";
import { callMain, isTransportUncertain } from "../apps/actions/worker-rpc-client.js";
import type { WorkerRpcHandler } from "../apps/actions/worker-rpc.js";
import { parseWorkerCallParams } from "../lib/worker-call-params.js";
import { approvedSendId, withForwardedApprovalId } from "../connections/approved-send.js";
import { CALL_TIMEOUT_MS } from "../connections/connection-actions.js";
import { MAIL_ACTIONS, registerMailActions } from "../connections/mail-search.js";
import { PULL_ACTIONS, registerPullActions } from "../connections/pull-actions.js";

const METHOD = "connectionTool.execute";
const FIND = "connectionTool.find";
const PREVIEW = "connectionTool.preview";
const STATIC_ACTIONS: ReadonlySet<string> = new Set([...MAIL_ACTIONS, ...PULL_ACTIONS]);
const paramsSchema = z
  .object({
    name: z.string().min(1),
    args: z.record(z.string(), z.unknown()),
    account: z.string().optional(),
    approvalId: z.string().min(1).optional(),
  })
  .strict();

const findSchema = z.strictObject({ name: z.string().min(1), account: z.string().optional() });
const previewSchema = z.strictObject({
  name: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
  account: z.string().optional(),
});

export type Call = (
  method: string,
  params: unknown,
  options?: { timeoutMs: number },
) => Promise<unknown>;

/** The tools that only main can run, those of connected services and devices. */
export interface MainTools {
  get(name: string): Action | undefined;
  /** How long a caller waits for action `name`. */
  callMs(name: string): number;
}

/** One of {@link MainTools}, on the account a call means, as main describes it
 *  to a worker. */
type FoundTool = Pick<AccountAction, "config" | "inputSchema" | "account" | "refused"> & {
  timeoutMs: number;
};

/** Hands a call to main, which alone holds the credentials. */
const forwardWith =
  (call: Call, timeoutMs = CALL_TIMEOUT_MS) =>
  async (name: string, args: Record<string, unknown>, approvalId?: string, account?: string) => {
    try {
      return (await call(
        METHOD,
        {
          name,
          args,
          ...(approvalId ? { approvalId } : {}),
          ...(account === undefined ? {} : { account }),
        },
        { timeoutMs },
      )) as ActionResult;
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

/** Workers share the tools' contracts and approval gate, but never the credentials. */
export function registerConnectionToolProxies(
  actions: Pick<ActionRegistry, "register">,
  call: Call = callMain,
): void {
  const forward = forwardWith(call);
  registerMailActions(actions, undefined, forward);
  registerPullActions(actions, undefined, forward);
}

/** Finds a connected service's or a device's tool for a worker, on the account a
 *  call means. Accounts come and go while a worker lives, so it asks main each time. */
export async function findConnectionTool(
  name: string,
  asked?: string,
  call: Call = callMain,
): Promise<AccountAction | undefined> {
  const found = (await call(FIND, { name, account: asked })) as FoundTool | null;
  if (!found) return undefined;
  const { timeoutMs, ...tool } = found;
  const { account } = tool;
  const action: AccountAction = {
    ...tool,
    execute: (args) =>
      forwardWith(call, timeoutMs)(
        name,
        args,
        tool.config.requiresApproval ? approvedSendId() : undefined,
        account,
      ),
  };
  if (!tool.config.requiresApproval) return action;
  return withApprovalPerCall({
    ...action,
    preview: async (args) =>
      ((await call(PREVIEW, { name, args, account })) as PreviewPayload | null) ?? undefined,
  });
}

/** Only an action's own body reaches its credential-bearing main implementation. */
export function connectionToolWorkerCalls(
  actions: Pick<ActionRegistry, "get">,
  tools?: MainTools,
): Record<string, WorkerRpcHandler> {
  const toolAction = (name: string, account?: string) => {
    const action = tools?.get(name);
    return action && onAccount(action, account);
  };
  return {
    [FIND]: async (params): Promise<FoundTool | null> => {
      const { name, account: asked } = parseWorkerCallParams(FIND, findSchema, params);
      const action = toolAction(name, asked);
      if (!action || !tools) return null;
      const { config, inputSchema, account, refused } = action;
      return { config, inputSchema, account, refused, timeoutMs: tools.callMs(name) };
    },
    [PREVIEW]: async (params) => {
      const { name, args, account } = parseWorkerCallParams(PREVIEW, previewSchema, params);
      return toolAction(name, account)?.preview?.(args);
    },
    [METHOD]: async (params, caller) => {
      const { name, args, account, approvalId } = parseWorkerCallParams(
        METHOD,
        paramsSchema,
        params,
      );
      // Caller metadata is only a routing check. Main independently claims
      // the exact resolved approval, even if a worker forges it.
      if (caller?.callerActionName !== name) {
        return { status: "error", error: `${name} can only be called from its own action.` };
      }
      const action = STATIC_ACTIONS.has(name) ? actions.get(name) : toolAction(name, account);
      if (!action) return { status: "error", error: `${name} is unavailable.` };
      // As the calling turn, since a device answers the guardian's turns alone.
      return actionExecutionContext.run(
        {
          executionId: "",
          rootExecutionId: "",
          initiator: "worker",
          ...caller.callerActionContext,
        },
        () => withForwardedApprovalId(approvalId, () => action.execute(args)),
      );
    },
  };
}

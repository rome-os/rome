import { z } from "zod";
import type {
  Action,
  ActionRegistry,
  ActionResult,
  PreviewPayload,
} from "../apps/actions/types.js";
import { callMain, isTransportUncertain } from "../apps/actions/worker-rpc-client.js";
import type { WorkerRpcHandler } from "../apps/actions/worker-rpc.js";
import { parseWorkerCallParams } from "../lib/worker-call-params.js";
import { approvedSendId, withForwardedApprovalId } from "../connections/approved-send.js";
import {
  ACCOUNT_TOOL_ACTION,
  type Connectors,
  registerAccountToolCall,
} from "../connections/connectors/connectors.js";
import { CALL_TIMEOUT_MS } from "../connections/connectors/tool.js";
import { GMAIL_SEND_ACTION } from "../connections/gmail/actions.js";
import { GMAIL_UPLOAD_TIMEOUT_MS } from "../connections/gmail/attachments.js";
import { MAIL_ACTIONS, registerMailActions } from "../connections/mail-search.js";
import { PULL_ACTIONS, registerPullActions } from "../connections/pull-actions.js";
import { SERVICE_TOOLS } from "../connections/service-tools.js";
import { registerConnectionTools } from "../connections/tool.js";

const METHOD = "connectionTool.execute";
const FIND = "connectorTool.find";
const PREVIEW = "connectorTool.preview";
const STATIC_ACTIONS: ReadonlySet<string> = new Set([
  ...SERVICE_TOOLS.map((tool) => tool.name),
  ...MAIL_ACTIONS,
  ...PULL_ACTIONS,
  ACCOUNT_TOOL_ACTION,
]);
const paramsSchema = z
  .object({
    name: z.string().min(1),
    args: z.record(z.string(), z.unknown()),
    approvalId: z.string().min(1).optional(),
  })
  .strict();

const findSchema = z.strictObject({ name: z.string().min(1) });
const previewSchema = z.strictObject({
  name: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
});

export type Call = (
  method: string,
  params: unknown,
  options?: { timeoutMs: number },
) => Promise<unknown>;

/** A connected account's tool as main describes it to a worker. */
type FoundTool = Pick<Action, "config" | "inputSchema"> & { timeoutMs: number };

/** Hands a call to main, which alone holds the credentials. */
const forwardWith =
  (call: Call, timeoutMs = CALL_TIMEOUT_MS) =>
  async (name: string, args: Record<string, unknown>, approvalId?: string) => {
    try {
      return (await call(
        METHOD,
        { name, args, ...(approvalId ? { approvalId } : {}) },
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
  registerConnectionTools(actions, SERVICE_TOOLS, undefined, {
    forward: (name, args, approvalId) =>
      // A Gmail upload also needs its profile read and file checks before it starts.
      name === GMAIL_SEND_ACTION && Array.isArray(args.attachments)
        ? forwardWith(call, GMAIL_UPLOAD_TIMEOUT_MS + 45_000)(name, args, approvalId)
        : forward(name, args, approvalId),
  });
  registerAccountToolCall(actions, (input) => forward(ACCOUNT_TOOL_ACTION, input));
  registerMailActions(actions, undefined, forward);
  registerPullActions(actions, undefined, forward);
}

/** Finds a connected account's tool for a worker. Accounts come and go while a
 *  worker lives, so it asks main each time. */
export async function findConnectorTool(
  name: string,
  call: Call = callMain,
): Promise<Action | undefined> {
  const found = (await call(FIND, { name })) as FoundTool | null;
  if (!found) return undefined;
  const { config, inputSchema, timeoutMs } = found;
  return {
    config,
    inputSchema,
    ...(config.requiresApproval
      ? { preview: (args) => call(PREVIEW, { name, args }) as Promise<PreviewPayload> }
      : {}),
    execute: (args) =>
      forwardWith(call, timeoutMs)(
        name,
        args,
        config.requiresApproval ? approvedSendId() : undefined,
      ),
  };
}

/** Only an action's own body reaches its credential-bearing main implementation. */
export function connectionToolWorkerCalls(
  actions: Pick<ActionRegistry, "get">,
  connectors?: Pick<Connectors, "actionNames" | "callMs">,
): Record<string, WorkerRpcHandler> {
  const connectorAction = (name: string) =>
    connectors?.actionNames.has(name) ? actions.get(name) : undefined;
  return {
    [FIND]: async (params): Promise<FoundTool | null> => {
      const { name } = parseWorkerCallParams(FIND, findSchema, params);
      const action = connectorAction(name);
      if (!action || !connectors) return null;
      const { config, inputSchema } = action;
      return { config, inputSchema, timeoutMs: connectors.callMs(name) };
    },
    [PREVIEW]: async (params) => {
      const { name, args } = parseWorkerCallParams(PREVIEW, previewSchema, params);
      return connectorAction(name)?.preview?.(args);
    },
    [METHOD]: async (params, caller) => {
      const { name, args, approvalId } = parseWorkerCallParams(METHOD, paramsSchema, params);
      // Caller metadata is only a routing check. Main independently claims
      // the exact resolved approval, even if a worker forges it.
      if (caller?.callerActionName !== name) {
        return { status: "error", error: `${name} can only be called from its own action.` };
      }
      const action = STATIC_ACTIONS.has(name) ? actions.get(name) : connectorAction(name);
      if (!action) return { status: "error", error: `${name} is unavailable.` };
      return withForwardedApprovalId(approvalId, () => action.execute(args));
    },
  };
}

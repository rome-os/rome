import { isRecord } from "../actions.js";
import { isUuid } from "../frame.js";
import { requestParams, type ActParams } from "./protocol.js";

/** Names a connection-pinned `computer.scoped.<operation>` call by its plain `computer.<operation>` name. */
export function computerUseAction(action: string): string {
  return action.startsWith("computer.scoped.")
    ? `computer.${action.slice("computer.scoped.".length)}`
    : action;
}

export function computerUseAuditFields(
  action: string,
  args: unknown,
): { actionId?: string; operation?: ActParams["action"] } {
  if (computerUseAction(action) !== "computer.act" || !isRecord(args)) return {};
  const {
    actionId,
    connectionId: _connection,
    scope: _scope,
    requestToken: _request,
    grantToken: _grant,
    requestId: _id,
    ...input
  } = args;
  if (!isUuid(actionId)) return {};
  const id = actionId.toLowerCase();
  try {
    return { actionId: id, operation: requestParams("act", input).action };
  } catch {
    return { actionId: id };
  }
}

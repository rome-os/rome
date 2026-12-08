import { isRecord } from "../actions.js";
import { requestParams, type ActParams } from "./protocol.js";

/** What the audit log keeps of a `computer.act` call: its kind, never its input. */
export function computerUseAuditFields(
  action: string,
  args: unknown,
): { operation?: ActParams["action"] } {
  if (action !== "computer.act" || !isRecord(args)) return {};
  const { session, ...input } = args;
  try {
    return { operation: requestParams("act", { ...input, binding: session }).action };
  } catch {
    return {};
  }
}

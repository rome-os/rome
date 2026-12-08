import { isRecord } from "../actions.js";
import { sessionParams, type ActParams } from "./protocol.js";

/** What the audit log keeps of a `computer.act` call: its kind, never its input. */
export function computerUseAuditFields(
  action: string,
  args: unknown,
): { operation?: ActParams["action"] } {
  if (action !== "computer.act" || !isRecord(args)) return {};
  const { chat: _, ...input } = args;
  try {
    return { operation: sessionParams("act", input).action };
  } catch {
    return {};
  }
}

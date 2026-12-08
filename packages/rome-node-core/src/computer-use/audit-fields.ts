import { isRecord } from "../actions.js";
import { sessionParams, type ActParams } from "./protocol.js";

/** What the audit log keeps of a `computer.act` call: its kind, never its input. */
export function computerUseAuditFields(
  action: string,
  args: unknown,
): { operation?: ActParams["action"] } {
  if (action !== "computer.act" || !isRecord(args)) return {};
  try {
    return { operation: sessionParams("act", args).action };
  } catch {
    return {};
  }
}

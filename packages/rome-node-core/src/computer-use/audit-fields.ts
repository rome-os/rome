import { isRecord } from "../actions.js";
import { sessionParams, treeRequest, type Step } from "./protocol.js";

/** What the audit log keeps of a `computer.act` call: its kind, never its input. */
export function computerUseAuditFields(
  action: string,
  args: unknown,
): { operation?: Step["type"] | Step["type"][] } {
  if (action !== "computer.act" || !isRecord(args)) return {};
  try {
    const types = sessionParams("act", treeRequest(args).params).steps.map((step) => step.type);
    return { operation: types.length === 1 ? types[0] : types };
  } catch {
    return {};
  }
}

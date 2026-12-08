import { isRecord } from "../actions.js";
import { sessionParams, type Step } from "./protocol.js";

/** What the audit log keeps of a `computer.act` call: its kind, never its input. */
export function computerUseAuditFields(
  action: string,
  args: unknown,
): { operation?: Step["type"] | Step["type"][] } {
  if (action !== "computer.act" || !isRecord(args)) return {};
  const { chat: _, ...input } = args;
  try {
    const types = sessionParams("act", input).steps.map((step) => step.type);
    return { operation: types.length === 1 ? types[0] : types };
  } catch {
    return {};
  }
}

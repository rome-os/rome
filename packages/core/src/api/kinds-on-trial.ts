// Kinds of connection still on trial. Rome offers one, and starts a new
// connection of it, only where the kind's feature gate is on for this instance.
// A connection made while the gate was on keeps working when it is turned off.

import { checkGate } from "@rome-os/libs/feature-flags";
import { resolveInstanceSlug } from "../instance/runtime.js";

/** Feature gate of each kind of connection on trial. Remove a kind once its
 *  gate is on for everyone. */
export const KIND_GATES: Readonly<Record<string, string>> = {
  line: "line_connection",
};

/** Whether Rome offers `kind` on this instance. Keyed on the instance slug;
 *  `FEATURE_GATE_<GATE>` forces it either way. */
export async function kindOffered(kind: string): Promise<boolean> {
  const gate = KIND_GATES[kind];
  if (!gate) return true;
  return checkGate(gate, resolveInstanceSlug() ?? "");
}

/** Feature gate of adding a service by its address. */
export const REMOTE_MCP_GATE = "rome_remote_mcp";

/** Whether Rome offers to add a service by its address on this instance. One
 *  already added keeps working, and can be reconnected, when this turns off. */
export const remoteMcpOffered = (): Promise<boolean> =>
  checkGate(REMOTE_MCP_GATE, resolveInstanceSlug() ?? "");

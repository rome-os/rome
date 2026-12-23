// Routines saved while a tool was named for its service, not for the account.
// Goes once no instance has a routine saved under an old name.

import type { ConnectionRegistry } from "../registry.js";
import { ACCOUNT_TOOL_ACTION, type Connectors } from "./connectors.js";

/** Each old action name, with the same call of the account's tool. `account` is
 *  the platform's own id for the account, when the old call named one. */
export type OldCalls = Readonly<
  Record<
    string,
    (args: Record<string, unknown>) => {
      tool: string;
      account?: string;
      args: Record<string, unknown>;
    }
  >
>;

/** The saved call under today's names, or null when it uses no old name. It is
 *  the account's own tool where one account is meant. Otherwise it goes by
 *  service, which says what stands in the way when the routine runs. */
export function currentCallOf(
  registry: Pick<ConnectionRegistry, "getDescriptor" | "registeredKinds">,
  connectors: Pick<Connectors, "meant" | "actionName">,
  actionName: string,
  saved: Record<string, unknown>,
): { actionName: string; args: Record<string, unknown> } | null {
  for (const service of registry.registeredKinds()) {
    const old = registry.getDescriptor(service)?.oldCalls;
    if (!old || !Object.hasOwn(old, actionName)) continue;
    const call = old[actionName](saved);
    const meant = connectors.meant(service, call.account);
    return meant.length === 1
      ? { actionName: connectors.actionName(meant[0], call.tool), args: call.args }
      : { actionName: ACCOUNT_TOOL_ACTION, args: { service, ...call } };
  }
  return null;
}

// Routines saved while a tool was named for its service, not for the account.
// Goes once no instance has a routine saved under an old name.

import { platformOf } from "../platform.js";
import type { ConnectionRegistry } from "../registry.js";
import { ACCOUNT_TOOL_ACTION, accountToolCallSchema, type Connectors } from "./connectors.js";

/** Each old action name, with the same call of the account's tool. `account` is
 *  the platform's own id for the account or the address it is shown by, when the
 *  old call named one, and `connection` the id of the connection, when it named that. */
export type OldCalls = Readonly<
  Record<
    string,
    (args: Record<string, unknown>) => {
      tool: string;
      account?: string;
      connection?: string;
      args: Record<string, unknown>;
    }
  >
>;

/** The saved call as the account's own tool, or null to leave it as it is. While
 *  no account is connected, or more than one could be meant, an old name goes by
 *  service instead: that says what stands in the way when the routine runs, and
 *  becomes the account's own tool once one is connected. */
export function currentCallOf(
  registry: Pick<ConnectionRegistry, "getDescriptor" | "registeredKinds">,
  connectors: Pick<Connectors, "meant" | "actionName">,
  actionName: string,
  saved: Record<string, unknown>,
): { actionName: string; args: Record<string, unknown> } | null {
  const byService = accountToolCallSchema.safeParse(
    actionName === ACCOUNT_TOOL_ACTION ? saved : renamed(registry, actionName, saved),
  );
  if (!byService.success) return null;
  const { tool, args } = byService.data;
  const meant = connectors.meant(byService.data);
  if (meant.length === 1) return { actionName: connectors.actionName(meant[0], tool), args };
  return actionName === ACCOUNT_TOOL_ACTION
    ? null
    : { actionName: ACCOUNT_TOOL_ACTION, args: byService.data };
}

function renamed(
  registry: Pick<ConnectionRegistry, "getDescriptor" | "registeredKinds">,
  actionName: string,
  saved: Record<string, unknown>,
) {
  for (const kind of registry.registeredKinds()) {
    const old = registry.getDescriptor(kind)?.oldCalls;
    if (old && Object.hasOwn(old, actionName))
      return { service: platformOf(kind), ...old[actionName](saved) };
  }
  return null;
}

// Routines saved while a tool had a global name and found its account in its
// arguments. Goes once no instance has a routine saved under an old name.

import type { SignedInAccounts } from "./connectors.js";

/** Each old action name, with the same call of the service's tool. `account` is
 *  the account as Rome shows it, when the old call named one, and `connection`
 *  the id of the connection, when it named that, which then decides alone. */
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

/** A call saved under an old name as the service's own tool, on the account it
 *  was for. Undefined for any other call, and for one whose account Rome cannot
 *  tell: its connection is gone, or it names no account and the service has none
 *  or several. That one stays as it is, so it fails and never reaches another
 *  account. */
export function currentCallOf(
  accounts: Pick<SignedInAccounts, "all" | "services">,
  oldCallsOf: (kind: string) => OldCalls | undefined,
  actionName: string,
  saved: Record<string, unknown>,
): { actionName: string; account: string; args: Record<string, unknown> } | undefined {
  for (const { id, kind } of accounts.services()) {
    const old = oldCallsOf(kind);
    if (!old || !Object.hasOwn(old, actionName)) continue;
    const { tool, account, connection, args } = old[actionName](saved);
    const there = accounts.all().filter(({ service }) => service === id);
    const meant =
      connection === undefined
        ? there
        : there.filter(({ connectionId }) => connectionId === connection);
    const reached =
      connection === undefined && account !== undefined
        ? account
        : meant.length === 1
          ? meant[0].account
          : undefined;
    return reached === undefined
      ? undefined
      : { actionName: `${id}:${tool}`, account: reached, args };
  }
  return undefined;
}

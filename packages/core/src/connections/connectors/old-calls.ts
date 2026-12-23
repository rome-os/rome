// Routines saved while a tool had a global name and found its account in its
// arguments. Goes once no instance has a routine saved under an old name.

import type { SignedInAccounts } from "./connectors.js";

/** Each old action name, with the same call of the service's tool. `account` is
 *  the account as Rome shows it, when the old call named one, and `connection`
 *  the id of the connection, when it named that. */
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

/** Stands for the account of a connection that is gone. No service has an
 *  account of this name, so the call never runs on another one. */
export const DISCONNECTED_ACCOUNT = "an account that was disconnected";

/** A call saved under an old name as the service's own tool, or undefined for
 *  any other call. A call that says nothing of its account is kept without one. */
export function currentCallOf(
  accounts: Pick<SignedInAccounts, "all" | "services">,
  oldCallsOf: (kind: string) => OldCalls | undefined,
  actionName: string,
  saved: Record<string, unknown>,
): { actionName: string; account?: string; args: Record<string, unknown> } | undefined {
  for (const { id, kind } of accounts.services()) {
    const old = oldCallsOf(kind);
    if (!old || !Object.hasOwn(old, actionName)) continue;
    const { tool, account, connection, args } = old[actionName](saved);
    const reached =
      connection === undefined
        ? account
        : (accounts.all().find(({ connectionId }) => connectionId === connection)?.account ??
          account ??
          DISCONNECTED_ACCOUNT);
    return { actionName: `${id}:${tool}`, account: reached, args };
  }
  return undefined;
}

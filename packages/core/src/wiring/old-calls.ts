// Routines saved while a tool had a global name and found its account in its
// arguments. Goes once no instance has a routine saved under an old name.

import type { HeldConnections } from "../connections/connection-layer/connections.js";
import { normalizeShopifyShopDomain } from "../connections/oauth/oauth-providers.js";

type Args = Record<string, unknown>;

/** An old call as the call of the service's tool. `account` is the account as Rome shows it,
 *  when the old call named one, and `connection` the id of the connection, when it named that,
 *  which then decides alone. */
interface Call {
  service: string;
  tool: string;
  account?: string;
  connection?: string;
  args: Args;
}

/** A mail call that depended on the mailbox named its connection, which only ever reaches one
 *  account, whichever of its addresses `from` gave. Without one the address decides. The
 *  service's own host is the only one a call may reach. */
const mail =
  (service: string, tool: string) =>
  ({ connectionId, host: _host, ...args }: Args): Call => ({
    service,
    tool,
    ...(typeof connectionId === "string" ? { connection: connectionId } : {}),
    ...(typeof args.from === "string" ? { account: args.from } : {}),
    args,
  });

/** The old name of each tool that had one. */
export const OLD_CALLS: Readonly<Record<string, (args: Args) => Call>> = {
  "core:gmail_read": mail("gmail", "read"),
  "core:gmail_download_attachment": mail("gmail", "download"),
  "core:gmail_send": mail("gmail", "send"),
  "core:outlook_read": mail("outlook", "read"),
  "core:outlook_send": mail("outlook", "send"),
  "core:notion_call": ({ host: _host, ...args }) => ({ service: "notion", tool: "call", args }),
  "core:notion_write": ({ connectionId, ...args }) => ({
    service: "notion",
    tool: "write",
    connection: String(connectionId),
    args,
  }),
  "system:call_github": (args) => ({ service: "github", tool: "call", args }),
  "system:call_shopify": ({ host, ...args }) => ({
    service: "shopify",
    tool: "call",
    ...(typeof host === "string" ? { account: normalizeShopifyShopDomain(host) ?? host } : {}),
    args,
  }),
};

/** A call saved under an old name as the service's own tool, on the account it
 *  was for. Undefined for any other call, and for one whose account Rome cannot
 *  tell: its connection is gone, or it names no account and the service has none
 *  or several. That one stays as it is, so it fails and never reaches another
 *  account. */
export function currentCallOf(
  accounts: Pick<HeldConnections, "all">,
  actionName: string,
  saved: Args,
): { actionName: string; account: string; args: Args } | undefined {
  if (!Object.hasOwn(OLD_CALLS, actionName)) return undefined;
  const { service, tool, account, connection, args } = OLD_CALLS[actionName](saved);
  const meant = accounts
    .all()
    .filter(
      (each) =>
        each.service === service && (connection === undefined || each.connectionId === connection),
    );
  const reached =
    connection === undefined && account !== undefined
      ? account
      : meant.length === 1
        ? meant[0].account
        : undefined;
  return reached === undefined
    ? undefined
    : { actionName: `${service}:${tool}`, account: reached, args };
}

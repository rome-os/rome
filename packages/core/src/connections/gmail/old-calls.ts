// Calls saved while Rome held one mailbox, under the names its tools had then.

import type { Connector } from "../connectors/connectors.js";

const TOOLS: Readonly<Record<string, string>> = {
  "core:gmail_read": "read",
  "core:gmail_download_attachment": "download",
  "core:gmail_send": "send",
};

/** A routine's saved Gmail call as the same call of the one connected
 *  mailbox, or null to leave it as it is: any other call, or no single mailbox
 *  it can mean. */
export function gmailCallOf(
  connectors: readonly Connector[],
  actionName: string,
  args: unknown,
): { actionName: string; args: unknown } | null {
  const mailboxes = connectors.filter(({ kind }) => kind === "google");
  const [mailbox] = mailboxes;
  if (!mailbox || mailboxes.length > 1) return null;
  const listed = Array.isArray(args);
  const input = ((listed ? args[0] : args) ?? {}) as Record<string, unknown>;
  const proxied =
    actionName === "connector:connector_proxy" &&
    String(input.toolkit).toLowerCase() === "gmail" &&
    "read";
  const tool = TOOLS[actionName] ?? proxied;
  if (!tool) return null;
  // The tool is one account's, so what named the account goes.
  const { toolkit: _toolkit, connectionId: _connection, from: _from, ...rest } = input;
  return {
    actionName: `${mailbox.prefix}:${tool}`,
    args: listed ? [rest, ...args.slice(1)] : rest,
  };
}

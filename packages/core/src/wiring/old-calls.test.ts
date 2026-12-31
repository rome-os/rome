import { expect, it } from "@rstest/core";
import type { HeldConnection } from "../connections/connection-layer/connections.js";
import { currentCallOf, OLD_CALLS } from "./old-calls.js";

const connected = (connectionId: string, account: string) =>
  ({ connectionId, account, service: "gmail" }) as HeldConnection;
const ann = connected("c1", "ann@x.com");
const bob = connected("c2", "bob@x.com");

const current = (
  saved: Record<string, unknown>,
  all: HeldConnection[] = [ann, bob],
  name = "core:gmail_send",
) => currentCallOf({ all: () => all }, name, saved);

const args = { to: "cy@x.com" };
const now = (account: string) => ({ actionName: "gmail:send", account, args });

const read = { path: "/v1/messages", query: { top: 5 } };
const send = { to: "cy@x.com", from: "alias@x.com" };

it.each<
  [name: string, saved: Record<string, unknown>, now: ReturnType<(typeof OLD_CALLS)[string]>]
>([
  [
    "core:gmail_read",
    { host: "gmail.googleapis.com", ...read },
    { service: "gmail", tool: "read", args: read },
  ],
  [
    "core:gmail_download_attachment",
    { connectionId: "c1", messageId: "m1" },
    { service: "gmail", tool: "download", connection: "c1", args: { messageId: "m1" } },
  ],
  [
    "core:gmail_send",
    { connectionId: "c1", ...send },
    { service: "gmail", tool: "send", connection: "c1", account: "alias@x.com", args: send },
  ],
  [
    "core:outlook_read",
    { host: "graph.microsoft.com", ...read },
    { service: "outlook", tool: "read", args: read },
  ],
  [
    "core:outlook_send",
    send,
    { service: "outlook", tool: "send", account: "alias@x.com", args: send },
  ],
  [
    "core:notion_call",
    { host: "api.notion.com", ...read },
    { service: "notion", tool: "call", args: read },
  ],
  [
    "core:notion_write",
    { connectionId: "c1", operation: "trash" },
    { service: "notion", tool: "write", connection: "c1", args: { operation: "trash" } },
  ],
  ["system:call_github", read, { service: "github", tool: "call", args: read }],
  [
    "system:call_shopify",
    { host: "https://Acme.myshopify.com/", ...read },
    { service: "shopify", tool: "call", account: "acme.myshopify.com", args: read },
  ],
])("reads a call saved as %s as one of the service's own tool", (name, saved, now) => {
  expect(OLD_CALLS[name](saved)).toEqual(now);
});

it("carries an old call to the account or the connection it names", () => {
  const from = { ...args, from: "zoe@x.com" };
  expect(current(from)).toEqual({ ...now("zoe@x.com"), args: from });
  expect(current({ ...args, connectionId: "c2" })).toEqual(now("bob@x.com"));
  // The connection decides, whichever of its addresses the call gave.
  const alias = { ...args, from: "alias@x.com" };
  expect(current({ ...alias, connectionId: "c2" })).toEqual({ ...now("bob@x.com"), args: alias });
  expect(current(args, [ann])).toEqual(now("ann@x.com"));
});

it("leaves a call as it is when Rome cannot tell its account", () => {
  // The connection is gone, whoever else is connected.
  expect(current({ ...args, connectionId: "c9" }, [ann])).toBeUndefined();
  expect(current({ ...args, connectionId: "c9", from: "ann@x.com" }, [ann])).toBeUndefined();
  expect(current(args)).toBeUndefined();
  expect(current(args, [])).toBeUndefined();
  expect(current(args, [ann], "system:send_message")).toBeUndefined();
});

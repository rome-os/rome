import { expect, it } from "@rstest/core";
import type { HeldConnection } from "./connections.js";
import { currentCallOf } from "./old-calls.js";

const connected = (connectionId: string, account: string) =>
  ({ connectionId, account, service: "mail" }) as HeldConnection;
const ann = connected("c1", "ann@x.com");
const bob = connected("c2", "bob@x.com");

const current = (
  saved: Record<string, unknown>,
  all: HeldConnection[] = [ann, bob],
  name = "core:mail_send",
) =>
  currentCallOf(
    { all: () => all, services: () => [{ id: "mail", label: "Mail", kind: "google", events: [] }] },
    () => ({
      "core:mail_send": ({ from, connectionId, ...args }) => ({
        tool: "send",
        ...(from ? { account: String(from) } : {}),
        ...(connectionId ? { connection: String(connectionId) } : {}),
        args,
      }),
    }),
    name,
    saved,
  );

const args = { to: "cy@x.com" };
const now = (account: string) => ({ actionName: "mail:send", account, args });

it("carries an old call to the account or the connection it names", () => {
  expect(current({ ...args, from: "zoe@x.com" })).toEqual(now("zoe@x.com"));
  expect(current({ ...args, connectionId: "c2" })).toEqual(now("bob@x.com"));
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

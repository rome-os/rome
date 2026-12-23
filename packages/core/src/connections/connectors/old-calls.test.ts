import { expect, it } from "@rstest/core";
import type { SignedInAccount } from "./connectors.js";
import { currentCallOf, DISCONNECTED_ACCOUNT } from "./old-calls.js";

const accounts = {
  all: () => [{ connectionId: "c1", account: "ann@x.com" } as SignedInAccount],
  services: () => [{ id: "mail", label: "Mail", kind: "google" }],
};
const current = (saved: Record<string, unknown>, name = "core:mail_send") =>
  currentCallOf(
    accounts,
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

it("carries an old call to the account or the connection it names", () => {
  const args = { to: "bob@x.com" };
  const now = { actionName: "mail:send", args };
  expect(current({ ...args, connectionId: "c1" })).toEqual({ ...now, account: "ann@x.com" });
  expect(current({ ...args, from: "zoe@x.com" })).toEqual({ ...now, account: "zoe@x.com" });
  expect(current(args)).toEqual({ ...now, account: undefined });
  // The connection is gone, so the call must not run on another account.
  expect(current({ ...args, connectionId: "c9" })).toEqual({
    ...now,
    account: DISCONNECTED_ACCOUNT,
  });
  expect(current(args, "system:send_message")).toBeUndefined();
});

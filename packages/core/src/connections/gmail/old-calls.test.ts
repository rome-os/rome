import { expect, it } from "@rstest/core";
import type { Connector } from "../connectors/connectors.js";
import { gmailCallOf } from "./old-calls.js";

const mailbox = (prefix: string) => ({ kind: "google", prefix }) as Connector;
const message = { to: ["a@example.org"], subject: "Hi", body: "Hello" };

it("turns a saved Gmail call into the same call of the one connected mailbox", () => {
  const one = [mailbox("gmail"), { kind: "mcp", prefix: "linear" } as Connector];
  expect(
    gmailCallOf(one, "core:gmail_send", [
      { connectionId: "google-1", from: "me@example.org", ...message },
    ]),
  ).toEqual({ actionName: "gmail:send", args: [message] });
  const read = { path: "/gmail/v1/users/me/messages", method: "GET" };
  expect(gmailCallOf(one, "connector:connector_proxy", [{ toolkit: "gmail", ...read }])).toEqual({
    actionName: "gmail:read",
    args: [read],
  });
});

it("leaves every other call, and one that could mean two mailboxes", () => {
  const one = [mailbox("gmail")];
  expect(gmailCallOf(one, "connector:connector_proxy", [{ toolkit: "linear" }])).toBeNull();
  expect(gmailCallOf(one, "system:send_message", [{}])).toBeNull();
  const two = [mailbox("gmail-work"), mailbox("gmail-home")];
  expect(gmailCallOf(two, "core:gmail_send", [message])).toBeNull();
  expect(gmailCallOf([], "core:gmail_send", [message])).toBeNull();
});

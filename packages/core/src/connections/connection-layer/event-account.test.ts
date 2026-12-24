import { expect, it } from "@rstest/core";
import { eventAccountFor } from "./event-account.js";

const MAIL = "provider:event:gmail.new_message";
const connectionsWith = (...accounts: string[]) => ({
  services: () => [{ id: "gmail", label: "Gmail" }],
  events: () => [
    {
      service: "gmail",
      name: "new_message",
      description: "New mail.",
      accounts,
      inputSchema: { type: "object" as const },
    },
  ],
});

it("asks for an account only once there are several, and lists them", () => {
  expect(eventAccountFor(connectionsWith(), MAIL)).toEqual({ accounts: [] });
  expect(eventAccountFor(connectionsWith("yu@acme.com"), MAIL)).toEqual({
    accounts: ["yu@acme.com"],
  });
  const several = eventAccountFor(connectionsWith("yu@acme.com", "yu@home.com"), ` ${MAIL} `);
  expect(several.accounts).toEqual(["yu@acme.com", "yu@home.com"]);
  expect(several.error).toContain("yu@acme.com, yu@home.com");
});

it("spells a named account as Connections does, and refuses one that is not there", () => {
  const two = connectionsWith("yu@acme.com", "yu@home.com");
  expect(eventAccountFor(two, MAIL, "Yu@Home.com")).toEqual({ account: "yu@home.com" });
  expect(eventAccountFor(two, MAIL, "li@acme.com").error).toContain("yu@acme.com, yu@home.com");
  expect(eventAccountFor(connectionsWith(), MAIL, "yu@acme.com").error).toContain("not connected");
  expect(eventAccountFor(connectionsWith("Yu", "yu"), MAIL, "yu").error).toContain("More than one");
});

it("takes no account for an event that no connected service has", () => {
  const one = connectionsWith("yu@acme.com");
  expect(eventAccountFor(one, "order.created")).toEqual({});
  expect(eventAccountFor(one, "provider:event:gmailish.new_message")).toEqual({});
  expect(eventAccountFor(one, "order.created", "yu@acme.com").error).toContain("leave its account");
});

// @rstest-environment jsdom
import { describe, expect, it } from "@rstest/core";
import { resolveRoute, viewRoute } from "@/lib/connection-routes";
import { accountOf, kindOf } from "@/test/kinds";
import { connectionOf } from "@/test/service-page";

describe("resolveRoute", () => {
  const telegram = kindOf("telegram", {
    accounts: [accountOf("conn-1"), accountOf("conn-2")],
  });
  const email = kindOf("email", { accounts: [accountOf("conn-email")] });
  const github = kindOf("github_app", { otherWays: [kindOf("github")] });
  const kinds = [telegram, email, github];
  const connections = [
    connectionOf("email", { id: "conn-email", channel: "email-ch" }),
    connectionOf("telegram", { id: "conn-2", chatRules: ["session.reset"] }),
  ];

  it("opens a kind at its own route", () => {
    expect(resolveRoute(kinds, connections, "telegram")).toEqual({ kind: telegram, account: null });
  });

  it("opens one account of a kind of several by its id", () => {
    const view = resolveRoute(kinds, connections, "conn-2");
    expect(view).toEqual({ kind: telegram, account: telegram.accounts[1] });
    expect(viewRoute(view!)).toBe("conn-2");
  });

  it("opens the kind for one of several accounts with nothing inside, which has no page", () => {
    expect(resolveRoute(kinds, connections, "conn-1")).toEqual({ kind: telegram, account: null });
  });

  it("opens the kind for the account of a kind of one, by its id or its channel", () => {
    expect(resolveRoute(kinds, connections, "conn-email")).toEqual({ kind: email, account: null });
    expect(resolveRoute(kinds, connections, "email-ch")).toEqual({ kind: email, account: null });
  });

  it("opens the kind that shows another as one of its ways", () => {
    expect(viewRoute(resolveRoute(kinds, connections, "github")!)).toBe("github_app");
  });

  it("opens the kind left in place of one its connected account rules out", () => {
    const app = kindOf("github_app", { accounts: [accountOf("conn-app")] });
    expect(resolveRoute([app], [], "github")).toEqual({ kind: app, account: null });
  });

  it("is null for a route nothing holds", () => {
    expect(resolveRoute(kinds, connections, "nope")).toBeNull();
  });
});

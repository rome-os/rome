import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import { parseConnectionRequired } from "../connection-required.js";
import type { NotRun } from "../connection-layer/connections.js";
import { currentCallOf } from "../connection-layer/old-calls.js";
import { mailAccount } from "../mail-test-account.js";

const SCOPES = ["openid", "User.Read", "Mail.Read", "Mail.Send"];
const FROM = "guardian@example.com";
const message = { from: FROM, to: ["friend@example.com"], subject: "Hello", body: "Exact body" };
const ME = { path: "/v1.0/me" };
const errorOf = (result: unknown) => (result as { error: string }).error;

const accounts: Awaited<ReturnType<typeof mailAccount>>[] = [];
const fetch = rs.fn();
async function connect(scopes = SCOPES) {
  const account = await mailAccount("microsoft", scopes);
  accounts.push(account);
  return account;
}

/** Why a call without an approval did not run. */
const refused = (
  { connections }: Awaited<ReturnType<typeof mailAccount>>,
  tool: string,
  args: Record<string, unknown>,
  on?: string,
) =>
  Effect.runPromise(
    Effect.flip(connections.callTool({ service: "outlook", account: on, tool, args })),
  ) as Promise<NotRun>;

beforeEach(() => {
  fetch.mockImplementation(async () => Response.json({ mail: "Guardian@Example.com" }));
  rs.stubGlobal("fetch", fetch);
});
afterEach(() => {
  rs.unstubAllGlobals();
  fetch.mockReset();
  for (const account of accounts.splice(0)) account.close();
});

describe("Outlook tools", () => {
  it("needs approval for every send and previews the exact message", async () => {
    const account = await connect();
    const { reason, card } = await refused(account, "send", message);
    expect(reason).toBe("needs_approval");
    expect(card).toMatchObject({
      fields: [
        { label: "From", value: "guardian@example.com" },
        { label: "To", value: message.to[0] },
        { label: "Subject", value: message.subject },
        { label: "Body", value: message.body },
      ],
    });
    const hidden = await refused(account, "send", { ...message, bcc: ["hidden@example.com"] });
    expect(hidden).toMatchObject({
      reason: "bad_arguments",
      message: expect.stringContaining("Nothing was sent."),
    });
    expect(hidden.card).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("names Graph's own error code when a call is refused", async () => {
    const account = await connect();
    for (const [body, status, said] of [
      [{ error: { code: "syncStateNotFound" } }, 400, "HTTP 400 (syncStateNotFound)."],
      [{}, 503, "HTTP 503."],
    ] as const) {
      fetch.mockResolvedValueOnce(Response.json(body, { status }));
      expect(errorOf(await account.call("read", ME))).toBe(`Microsoft Graph returned ${said}`);
    }
  });

  it("sends nothing from an address that is not the mailbox's, and names the right one", async () => {
    const account = await connect();
    fetch.mockImplementation(async () => Response.json({ mail: "real@example.com" }));
    const error = errorOf(await account.approved("send", message));
    expect(error).toContain("sends from real@example.com, not guardian@example.com");
    expect(error).toContain("Nothing was sent.");
    expect(fetch).toHaveBeenCalledTimes(1);
    const right = { ...message, from: "Real@example.com" };
    expect(await account.approved("send", right)).toMatchObject({ status: "ok" });
  });

  it("sends neither of two sends approved at once whose from is not the mailbox's address", async () => {
    const account = await connect();
    fetch.mockImplementation(async () => Response.json({ mail: "real@example.com" }));
    const both = [account.approved("send", message), account.approved("send", message)];
    for (const result of await Promise.all(both))
      expect(errorOf(result)).toContain("Nothing was sent.");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps a saved send with the connection it named, or with its address when it named none", async () => {
    const account = await connect();
    const { id: connectionId } = account.connection;
    const saved = (name: string, args: Record<string, unknown>) =>
      currentCallOf(
        account.accounts,
        (kind) => account.registry.getDescriptor(kind)?.oldCalls,
        name,
        args,
      );
    const alias = { ...message, from: "alias@example.com" };
    const send = { actionName: "outlook:send", args: alias };
    expect(saved("core:outlook_send", { connectionId, ...alias })).toEqual({
      ...send,
      account: FROM,
    });
    expect(saved("core:outlook_send", alias)).toEqual({ ...send, account: alias.from });
    expect(saved("core:outlook_send", { connectionId: "gone", ...alias })).toBeUndefined();
    expect(saved("core:outlook_read", { connectionId: "gone", ...ME })).toBeUndefined();
    expect(await refused(account, "send", alias, alias.from)).toMatchObject({
      reason: "not_connected",
      message: expect.stringContaining(alias.from),
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("takes a page that is no answer of Graph's for no answer, not for mail that is not there", async () => {
    const account = await connect();
    for (const status of [200, 404]) {
      const page = new Response("<html>Sign in to the network</html>", { status });
      fetch.mockResolvedValueOnce(page);
      const error = errorOf(await account.call("read", { path: "/v1.0/me/messages" }));
      expect(error).toContain("did not answer");
    }
  });

  it("accepts Graph scopes with or without the resource prefix", async () => {
    const account = await connect(SCOPES.map((scope) => `https://graph.microsoft.com/${scope}`));
    expect(await account.call("read", ME)).toMatchObject({ status: "ok" });
    expect(await account.approved("send", message)).toMatchObject({ status: "ok" });
  });

  it("says which permission is missing, and calls nothing", async () => {
    for (const [scopes, tool] of [
      [["openid", "email"], "read"],
      [["User.Read", "Mail.Read"], "send"],
      [["Mail.Send"], "send"],
    ] as const) {
      const account = await connect([...scopes]);
      const error = errorOf(await account.approved(tool, tool === "read" ? ME : message));
      expect(parseConnectionRequired(error)).toMatchObject({
        kind: "microsoft",
        state: "missing_scope",
      });
      expect(error.includes("Nothing was sent.")).toBe(tool === "send");
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("names the argument of a read it refuses, and what to do instead", async () => {
    const account = await connect();
    for (const [args, reason] of [
      [{ path: "/v1.0/me/events" }, "must be /v1.0/me"],
      [{ ...ME, method: "POST" }, "Send with outlook:send"],
      [{ ...ME, host: "evil.example.com" }, 'the property "host"'],
    ] as const)
      expect(errorOf(await account.call("read", args))).toContain(reason);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("says whether a send with no answer may have gone, and never repeats it", async () => {
    const account = await connect();
    const timedOut = new DOMException("timed out", "TimeoutError");
    fetch.mockRejectedValueOnce(timedOut);
    const before = errorOf(await account.approved("send", message));
    expect(before).toContain("Nothing was sent.");
    expect(before).not.toContain("unknown");
    expect(fetch).toHaveBeenCalledTimes(1);

    fetch.mockResolvedValueOnce(Response.json({ mail: "guardian@example.com" }));
    fetch.mockRejectedValueOnce(timedOut);
    expect(errorOf(await account.approved("send", message))).toContain("outcome is unknown");
    expect(fetch).toHaveBeenCalledTimes(3);

    // A gateway's page in Graph's place. Graph itself accepts with an empty 202.
    for (const status of [202, 504]) {
      fetch.mockResolvedValueOnce(Response.json({ mail: "guardian@example.com" }));
      fetch.mockResolvedValueOnce(new Response("<html>Gateway</html>", { status }));
      expect(errorOf(await account.approved("send", message))).toContain("outcome is unknown");
    }
  });

  it("refuses a subject that is too long on the card, not after the approval", async () => {
    const subject = "😀".repeat(600);
    expect((await refused(await connect(), "send", { ...message, subject })).card).toMatchObject({
      summary: "Invalid message; nothing will be sent.",
    });
  });
});

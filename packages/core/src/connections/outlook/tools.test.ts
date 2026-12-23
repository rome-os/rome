import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { parseConnectionRequired } from "../connection-required.js";
import { ACCOUNT_TOOL_ACTION } from "../connectors/connectors.js";
import { currentCallOf } from "../connectors/old-calls.js";
import { mailAccount } from "../mail-test-account.js";

const SCOPES = ["openid", "User.Read", "Mail.Read", "Mail.Send"];
const message = { to: ["friend@example.com"], subject: "Hello", body: "Exact body" };
const ME = { path: "/v1.0/me" };
const errorOf = (result: unknown) => (result as { error: string }).error;

const accounts: Awaited<ReturnType<typeof mailAccount>>[] = [];
const fetch = rs.fn();
async function connect(scopes = SCOPES) {
  const account = await mailAccount("microsoft", scopes);
  accounts.push(account);
  return account;
}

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
  it("previews the exact message from the account", async () => {
    const send = (await connect()).action("send");
    expect(await send.preview!(message)).toMatchObject({
      kind: "generic",
      fields: [
        { label: "From", value: "guardian@example.com" },
        { label: "To", value: message.to[0] },
        { label: "Subject", value: message.subject },
        { label: "Body", value: message.body },
      ],
    });
    const hidden = { ...message, bcc: ["hidden@example.com"] };
    expect(await send.preview!(hidden)).toMatchObject({
      summary: expect.stringMatching(/^Invalid.*nothing will/),
    });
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

  it("corrects the address of an account whose sign-in gave another one, and asks again", async () => {
    const account = await connect();
    fetch.mockImplementation(async () => Response.json({ mail: "real@example.com" }));
    const error = errorOf(await account.approved("send", message));
    expect(error).toContain("real@example.com");
    expect(error).toContain("Nothing was sent.");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await account.action("send").preview!(message)).toMatchObject({
      fields: expect.arrayContaining([{ label: "From", value: "real@example.com" }]),
    });
    expect(await account.approved("send", message)).toMatchObject({ status: "ok" });
  });

  it("sends neither of two sends at once whose cards showed another address", async () => {
    const account = await connect();
    fetch.mockImplementation(async () => Response.json({ mail: "real@example.com" }));
    const both = [account.approved("send", message), account.approved("send", message)];
    for (const result of await Promise.all(both))
      expect(errorOf(result)).toContain("Nothing was sent.");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps a saved send that names only an address with that address", async () => {
    const account = await connect();
    const { accounts, connectors } = account;
    const saved = (from: string) =>
      currentCallOf(accounts, connectors, "core:outlook_send", { from, ...message })!;
    expect(saved("Guardian@Example.com")).toEqual({ actionName: "outlook:send", args: message });
    const other = saved("other@example.com");
    expect(other.actionName).toBe(ACCOUNT_TOOL_ACTION);
    expect(errorOf(await connectors.callOf(other.args as never))).toContain("other@example.com");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps a saved send with the connection it named, whatever address it gave", async () => {
    const account = await connect();
    const { accounts, connectors, connection } = account;
    const saved = (connectionId: string) =>
      currentCallOf(accounts, connectors, "core:outlook_send", {
        connectionId,
        from: "alias@example.com",
        ...message,
      })!;
    expect(saved(connection.id)).toEqual({ actionName: "outlook:send", args: message });
    const gone = saved("gone");
    expect(gone.actionName).toBe(ACCOUNT_TOOL_ACTION);
    const error = errorOf(await connectors.callOf(gone.args as never));
    expect(error).toContain("alias@example.com, is no longer connected");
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
      [{ ...ME, method: "POST" }, "Send with this account's send tool"],
      [{ ...ME, host: "evil.example.com" }, '"host"'],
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

    // A gateway's page in Graph's place.
    fetch.mockResolvedValueOnce(Response.json({ mail: "guardian@example.com" }));
    fetch.mockResolvedValueOnce(new Response("<html>Timeout</html>", { status: 504 }));
    expect(errorOf(await account.approved("send", message))).toContain("outcome is unknown");
  });

  it("refuses a subject that is too long on the card, not after the approval", async () => {
    const send = (await connect()).action("send");
    expect(await send.preview!({ ...message, subject: "😀".repeat(600) })).toMatchObject({
      summary: "Invalid message; nothing will be sent.",
    });
  });
});

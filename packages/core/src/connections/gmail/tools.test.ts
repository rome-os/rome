import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { parseConnectionRequired } from "../connection-required.js";
import { ACCOUNT_TOOL_ACTION } from "../connectors/connectors.js";
import { currentCallOf } from "../connectors/old-calls.js";
import { mailAccount } from "../mail-test-account.js";

const READ = "https://www.googleapis.com/auth/gmail.readonly";
const SEND = "https://www.googleapis.com/auth/gmail.send";
const message = { to: ["friend@example.com"], subject: "Hello", body: "Exact body" };
const PROFILE = { path: "/gmail/v1/users/me/profile" };
const errorOf = (result: unknown) => (result as { error: string }).error;

let account: Awaited<ReturnType<typeof mailAccount>>;
const fetch = rs.fn();
const connect = async (scopes = [READ, SEND]) => (account = await mailAccount("google", scopes));

beforeEach(() => {
  fetch.mockImplementation(async () => Response.json({ emailAddress: "guardian@example.com" }));
  rs.stubGlobal("fetch", fetch);
});
afterEach(() => {
  rs.unstubAllGlobals();
  fetch.mockReset();
  account.close();
});

describe("Gmail tools", () => {
  it("needs approval for every send and previews the exact message from the account", async () => {
    await connect();
    const send = account.action("send");
    expect(send.config.requiresApproval).toBe(true);
    const card = await send.preview!(message);
    expect(card).toMatchObject({
      kind: "generic",
      fields: [
        { label: "From", value: "guardian@example.com" },
        { label: "To", value: message.to[0] },
        { label: "Subject", value: message.subject },
        { label: "Body", value: message.body },
      ],
    });
    expect(await send.preview!({ ...message, cc: [], bcc: [] })).toEqual(card);
    expect(await account.call("send", message)).toMatchObject({ status: "error" });
    expect(fetch).not.toHaveBeenCalled();
    expect(await account.approved("send", message)).toMatchObject({ status: "ok" });
  });

  it("takes no sender and no connection, and shows an invalid message as one that sends nothing", async () => {
    await connect();
    for (const extra of [
      { from: "other@example.com" },
      { connectionId: "google-1" },
      { bcc: "hidden@example.com" },
      { subject: "ok\r\nBcc: hidden@example.com" },
      { inReplyTo: "<x>\r\nBcc: hidden" },
      { raw: "unapproved MIME" },
      { bcc: Array(50).fill("a@example.org") },
    ]) {
      const input = { ...message, ...extra };
      const card = await account.action("send").preview!(input);
      expect(card).toMatchObject({ summary: expect.stringMatching(/^Invalid.*nothing will/) });
      expect(await account.approved("send", input)).toMatchObject({ status: "error" });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("says which permission is missing, and calls nothing", async () => {
    for (const [scopes, tool] of [
      [["openid", "email"], "read"],
      [[SEND], "read"],
      [[SEND], "download"],
      [[READ], "send"],
      [[SEND], "send"],
    ] as const) {
      await connect([...scopes]);
      const args = tool === "read" ? PROFILE : message;
      const error = errorOf(await account.approved(tool, args));
      expect(parseConnectionRequired(error)).toMatchObject({
        kind: "google",
        state: "missing_scope",
        connect: "settings",
      });
      expect(error.includes("Nothing was sent.")).toBe(tool === "send");
      if (tool !== "send" || scopes[0] !== SEND) account.close();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("names the argument of a read it refuses, and what to do instead", async () => {
    await connect();
    const path = "/gmail/v1/users/me/messages/m1";
    for (const [args, reason] of [
      [{ path, query: { metadataHeaders: [1, 2] } }, "must be a string or a list of strings"],
      [{ path, query: { format: ["metadata", "full"] } }, "must be a string, number or boolean"],
      [{ path, query: { access_token: "x" } }, '"access_token"'],
      [{ path: "/gmail/v1/users/me/settings" }, "must be /gmail/v1/users/me/profile"],
      [{ path, method: "POST" }, "Send with this account's send tool"],
      [{ path, headers: { "X-HTTP-Method-Override": "DELETE" } }, '"headers"'],
      [{ path, body: {} }, '"body"'],
      [{ path, host: "storage.googleapis.com" }, '"host"'],
    ] as const)
      expect(errorOf(await account.call("read", args))).toContain(reason);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("says that a send with no answer may have gone, and does not send it again", async () => {
    await connect();
    fetch
      .mockImplementationOnce(async () => Response.json({ emailAddress: "guardian@example.com" }))
      .mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"));
    const error = errorOf(await account.approved("send", message));
    expect(error).toMatch(/outcome is unknown/);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("says that nothing was sent when the call before the send has no answer", async () => {
    await connect();
    fetch.mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"));
    const error = errorOf(await account.approved("send", message));
    expect(error).toContain("Nothing was sent.");
    expect(error).not.toContain("unknown");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("corrects the address when the card showed another one, and sends nothing", async () => {
    await connect();
    fetch.mockImplementation(async () => Response.json({ emailAddress: "renamed@example.com" }));
    const error = errorOf(await account.approved("send", message));
    expect(error).toContain("renamed@example.com");
    expect(error).toContain("Nothing was sent.");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await account.action("send").preview!(message)).toMatchObject({
      fields: expect.arrayContaining([{ label: "From", value: "renamed@example.com" }]),
    });
    expect(await account.approved("send", message)).toMatchObject({ status: "ok" });
  });

  it("says a send may have gone when a gateway answered in Gmail's place", async () => {
    await connect();
    fetch
      .mockResolvedValueOnce(Response.json({ emailAddress: "guardian@example.com" }))
      .mockResolvedValueOnce(new Response("<html>Bad gateway</html>", { status: 502 }));
    expect(errorOf(await account.approved("send", message))).toContain("outcome is unknown");
  });

  it("says which limit a message is over, and that nothing was sent", async () => {
    await connect();
    const to = Array(50).fill("a@example.org");
    const error = errorOf(await account.approved("send", { ...message, to, cc: to }));
    expect(error).toContain("more than 50 recipients");
    expect(error).toContain("Nothing was sent");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("gives an upload the time it takes before a worker stops waiting", async () => {
    await connect();
    // The profile read may take 30 seconds and the upload 150.
    expect(account.connectors.callMs("gmail:send")).toBeGreaterThan(180_000);
  });

  it("sends neither of two sends at once whose cards showed another address", async () => {
    await connect();
    fetch.mockImplementation(async () => Response.json({ emailAddress: "renamed@example.com" }));
    const both = [account.approved("send", message), account.approved("send", message)];
    for (const result of await Promise.all(both))
      expect(errorOf(result)).toContain("Nothing was sent.");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps a saved send that names only an address with that address", async () => {
    await connect();
    const { accounts, connectors } = account;
    const saved = (from: string) =>
      currentCallOf(accounts, connectors, "core:gmail_send", { from, ...message })!;
    expect(saved("Guardian@Example.com")).toEqual({ actionName: "gmail:send", args: message });
    const other = saved("other@example.com");
    expect(other.actionName).toBe(ACCOUNT_TOOL_ACTION);
    expect(errorOf(await connectors.callOf(other.args as never))).toContain("other@example.com");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps a saved send with the connection it named, whatever address it gave", async () => {
    await connect();
    const { accounts, connectors, connection } = account;
    const saved = (connectionId: string) =>
      currentCallOf(accounts, connectors, "core:gmail_send", {
        connectionId,
        from: "alias@example.com",
        ...message,
      })!;
    expect(saved(connection.id)).toEqual({ actionName: "gmail:send", args: message });
    const gone = saved("gone");
    expect(gone.actionName).toBe(ACCOUNT_TOOL_ACTION);
    const error = errorOf(await connectors.callOf(gone.args as never));
    expect(error).toContain("alias@example.com, is no longer connected");
    // A download names its mailbox the same way.
    const file = { messageId: "m", partId: "0" };
    const download = (connectionId: string) =>
      currentCallOf(accounts, connectors, "core:gmail_download_attachment", {
        connectionId,
        ...file,
      })!.actionName;
    expect(download(connection.id)).toBe("gmail:download");
    expect(download("gone")).toBe(ACCOUNT_TOOL_ACTION);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("takes a page that is no answer of Gmail's for no answer, not for mail that is not there", async () => {
    await connect();
    for (const status of [200, 404]) {
      const page = new Response("<html>Sign in to the network</html>", { status });
      fetch.mockResolvedValueOnce(page);
      const error = errorOf(await account.call("read", { path: "/gmail/v1/users/me/messages" }));
      expect(error).toContain("did not answer");
    }
  });

  it("reports Gmail's own refusal", async () => {
    await connect();
    fetch.mockResolvedValue(Response.json({}, { status: 403 }));
    expect(errorOf(await account.call("read", PROFILE))).toContain("403");
  });
});

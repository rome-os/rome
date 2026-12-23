import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import { parseConnectionRequired } from "../connection-required.js";
import { currentCallOf, DISCONNECTED_ACCOUNT } from "../connectors/old-calls.js";
import type { NotRun } from "../connectors/connectors.js";
import { mailAccount } from "../mail-test-account.js";

const READ = "https://www.googleapis.com/auth/gmail.readonly";
const SEND = "https://www.googleapis.com/auth/gmail.send";
const FROM = "guardian@example.com";
const message = { from: FROM, to: ["friend@example.com"], subject: "Hello", body: "Exact body" };
const PROFILE = { path: "/gmail/v1/users/me/profile" };
const FILE = { messageId: "m", partId: "0" };
const errorOf = (result: unknown) => (result as { error: string }).error;

let account: Awaited<ReturnType<typeof mailAccount>>;
const fetch = rs.fn();
/** Why a call without an approval did not run. */
const refused = (tool: string, args: Record<string, unknown>, on?: string) =>
  Effect.runPromise(
    Effect.flip(account.connectors.callTool({ service: "gmail", account: on, tool, args })),
  ) as Promise<NotRun>;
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
  it("needs approval for every send and previews the exact message", async () => {
    await connect();
    const { card, reason } = await refused("send", message);
    expect(reason).toBe("needs_approval");
    expect(card).toMatchObject({
      fields: [
        { label: "From", value: "guardian@example.com" },
        { label: "To", value: message.to[0] },
        { label: "Subject", value: message.subject },
        { label: "Body", value: message.body },
      ],
    });
    expect((await refused("send", { ...message, cc: [], bcc: [] })).card).toEqual(card);
    expect(await account.call("send", message)).toMatchObject({ status: "error" });
    expect(fetch).not.toHaveBeenCalled();
    expect(await account.approved("send", message)).toMatchObject({ status: "ok" });
  });

  it("takes no connection and no hidden field, and asks no approval for an invalid message", async () => {
    await connect();
    for (const extra of [
      { from: undefined },
      { connectionId: "google-1" },
      { bcc: "hidden@example.com" },
      { subject: "ok\r\nBcc: hidden@example.com" },
      { inReplyTo: "<x>\r\nBcc: hidden" },
      { raw: "unapproved MIME" },
    ]) {
      const { reason, message: why, card } = await refused("send", { ...message, ...extra });
      expect(reason).toBe("bad_arguments");
      expect(why).toContain("Nothing was sent.");
      expect(card).toBeUndefined();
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
      const args = { read: PROFILE, download: FILE, send: message }[tool];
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
      [{ path: "/gmail/v1/users/me/settings" }, "must be /gmail/v1/users/me/profile"],
      [{ path, method: "POST" }, "Send with gmail:send"],
      [{ path, query: { metadataHeaders: [1, 2] } }, "args/query/metadataHeaders"],
      [{ path, query: { format: ["metadata", "full"] } }, "args/query/format"],
      [{ path, query: { access_token: "x" } }, 'the property "access_token"'],
      [{ path, headers: { "X-HTTP-Method-Override": "DELETE" } }, 'the property "headers"'],
      [{ path, body: {} }, 'the property "body"'],
      [{ path, host: "storage.googleapis.com" }, 'the property "host"'],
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

  it("sends nothing from an address that is not the mailbox's, and names the right one", async () => {
    await connect();
    fetch.mockImplementation(async () => Response.json({ emailAddress: "renamed@example.com" }));
    const error = errorOf(await account.approved("send", message));
    expect(error).toContain("sends from renamed@example.com, not guardian@example.com");
    expect(error).toContain("Nothing was sent.");
    expect(fetch).toHaveBeenCalledTimes(1);
    const right = { ...message, from: "renamed@example.com" };
    expect(await account.approved("send", right)).toMatchObject({ status: "ok" });
  });

  it("says a send may have gone when a gateway answered in Gmail's place", async () => {
    await connect();
    fetch
      .mockResolvedValueOnce(Response.json({ emailAddress: "guardian@example.com" }))
      .mockResolvedValueOnce(new Response("<html>Bad gateway</html>", { status: 502 }))
      .mockResolvedValueOnce(Response.json({ emailAddress: "guardian@example.com" }))
      .mockResolvedValueOnce(new Response("<html>Sign in</html>", { status: 202 }));
    for (const _ of [502, 202])
      expect(errorOf(await account.approved("send", message))).toContain("outcome is unknown");
    expect(fetch).toHaveBeenCalledTimes(4);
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
    expect(account.connectorActions.callMs("gmail:send")).toBeGreaterThan(180_000);
  });

  const saved = (name: string, args: Record<string, unknown>) =>
    currentCallOf(
      account.accounts,
      (kind) => account.registry.getDescriptor(kind)?.oldCalls,
      name,
      args,
    )!;

  it("keeps a saved send that names only an address with that address", async () => {
    await connect();
    const from = "other@example.com";
    const send = saved("core:gmail_send", { ...message, from });
    expect(send).toEqual({ actionName: "gmail:send", account: from, args: { ...message, from } });
    expect(await refused("send", send.args, send.account)).toMatchObject({
      reason: "not_connected",
      message: expect.stringContaining(from),
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps a saved call with the connection it named, whatever address it gave", async () => {
    await connect();
    const { id: connectionId } = account.connection;
    const alias = { ...message, from: "alias@example.com" };
    expect(saved("core:gmail_send", { connectionId, ...alias })).toEqual({
      actionName: "gmail:send",
      account: FROM,
      args: alias,
    });
    expect(saved("core:gmail_send", { connectionId: "gone", ...alias }).account).toBe(alias.from);
    const download = (id: string) =>
      saved("core:gmail_download_attachment", { connectionId: id, ...FILE });
    expect(download(connectionId)).toEqual({
      actionName: "gmail:download",
      account: FROM,
      args: FILE,
    });
    expect(download("gone").account).toBe(DISCONNECTED_ACCOUNT);
  });

  it("takes a page that is no answer of Gmail's for no answer, not for mail that is not there", async () => {
    await connect();
    for (const [body, status] of [
      ["<html>Sign in to the network</html>", 200],
      ["<html>Sign in to the network</html>", 404],
      ["", 404],
    ] as const) {
      fetch.mockResolvedValueOnce(new Response(body, { status }));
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

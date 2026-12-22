import { describe, expect, it, rs } from "@rstest/core";
import { ActionRegistryImpl } from "../../apps/actions/registry.js";
import { oneGmail } from "../connectors/test-fixtures.js";
import { toolData, toolError } from "../connectors/tool.js";
import { callGmailTool } from "./tools.js";
import { withForwardedApprovalId } from "../approved-send.js";

const message = {
  to: ["friend@example.com"],
  subject: "Hello",
  body: "Exact body",
};
const GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.send",
];
async function harness({ scopes = GMAIL_SCOPES, connected = true, broken = false } = {}) {
  const callTool = rs.fn().mockResolvedValue(toolData({ status: 200, data: { id: "message-1" } }));
  const actions = new ActionRegistryImpl();
  await oneGmail(actions, {
    act: broken ? null : { callTool },
    scopes,
    connected: () => connected,
  });
  return { actions, callTool };
}

describe("Gmail actions", () => {
  it("requires approval for every send and previews the exact typed message", async () => {
    const { actions, callTool } = await harness();
    const send = actions.get("gmail:send")!;
    expect(send.config.requiresApproval).toBe(true);
    expect(await send.preview!(message)).toMatchObject({
      kind: "generic",
      fields: [
        { label: "From", value: "guardian@example.com" },
        { label: "To", value: message.to[0] },
        { label: "Subject", value: message.subject },
        { label: "Body", value: message.body },
      ],
    });
    expect(callTool).not.toHaveBeenCalled();
    expect(await send.preview!({ ...message, cc: [], bcc: [] })).toEqual(
      await send.preview!(message),
    );
    expect(await send.execute(message)).toMatchObject({ status: "error" });
    expect(
      await withForwardedApprovalId("test-approved", () => send.execute(message)),
    ).toMatchObject({
      status: "ok",
    });
    expect(callTool).toHaveBeenCalledWith("send", message);
  });

  it("refuses arguments that name another account, and invalid message inputs", async () => {
    const { actions, callTool } = await harness();
    const send = actions.get("gmail:send")!;
    for (const input of [
      { ...message, from: "someone@example.com" },
      { ...message, bcc: "hidden@example.com" },
    ]) {
      expect(await send.execute(input)).toMatchObject({ status: "error" });
    }
    expect(callTool).not.toHaveBeenCalled();
  });

  it("has its tools while the account is connected, and says to fix a broken one", async () => {
    expect((await harness({ connected: false })).actions.get("gmail:read")).toBeUndefined();
    expect(
      await (await harness({ broken: true })).actions
        .get("gmail:read")!
        .execute({ path: "/gmail/v1/users/me/profile" }),
    ).toMatchObject({
      status: "error",
      error: expect.stringMatching(/^connection_broken: /),
    });
  });

  it("asks to connect Gmail again for a grant without Gmail read, and refuses ungranted sends", async () => {
    for (const scopes of [[], ["openid", "email", "profile"], [GMAIL_SCOPES[1]]]) {
      const { actions, callTool } = await harness({ scopes });
      expect(
        await actions.get("gmail:read")!.execute({ path: "/gmail/v1/users/me/profile" }),
      ).toMatchObject({ status: "error", error: expect.stringContaining("permission_missing:") });
      expect(callTool).not.toHaveBeenCalled();
    }
    const { actions, callTool } = await harness({ scopes: [GMAIL_SCOPES[0]] });
    expect(
      await actions.get("gmail:read")!.execute({ path: "/gmail/v1/users/me/profile" }),
    ).toMatchObject({ status: "ok" });
    callTool.mockClear();
    expect(
      await withForwardedApprovalId("test-approved", () =>
        actions.get("gmail:send")!.execute(message),
      ),
    ).toMatchObject({
      status: "error",
      error: expect.stringMatching(/^permission_missing: .*Nothing was sent/),
    });
    expect(callTool).not.toHaveBeenCalled();
  });

  it("names a missing send grant", async () => {
    const send = (scopes: string[]) =>
      withForwardedApprovalId("test-approved", async () =>
        (await harness({ scopes })).actions.get("gmail:send")!.execute(message),
      );
    for (const scopes of [[GMAIL_SCOPES[0]], [GMAIL_SCOPES[1]], []]) {
      expect(await send(scopes)).toMatchObject({
        status: "error",
        error: expect.stringMatching(/^permission_missing: /),
      });
    }
  });

  it("reads several headers as a list, and names the argument it refuses", async () => {
    const read = rs.fn().mockResolvedValue({ status: 200, data: {}, headers: {} });
    const call = (args: Record<string, unknown>) =>
      callGmailTool("read", args, { read, download: rs.fn(), send: rs.fn() });
    const path = "/gmail/v1/users/me/messages/m1";
    const query = { format: "metadata", metadataHeaders: ["From", "Subject", "Date"] };
    expect((await call({ path, query })).isError).toBeUndefined();
    expect(read).toHaveBeenCalledWith({ path, query });
    const refusals: Array<[Record<string, unknown>, string]> = [
      [
        { path, query: { metadataHeaders: [1, 2] } },
        "query.metadataHeaders must be a string or a list of strings",
      ],
      [
        { path, query: { format: ["metadata", "full"] } },
        "query.format must be a string, number or boolean",
      ],
      [{ path, query: { access_token: "x" } }, "query.access_token is not a Gmail read option"],
      [{ path: "/gmail/v1/users/me/settings" }, "path must be /gmail/v1/users/me/profile"],
      [{ path, method: "POST" }, "method must be GET"],
      [{ path, headers: { "X-HTTP-Method-Override": "DELETE" } }, "headers (HTTP request headers)"],
      [{ path, body: {} }, "body is not accepted"],
    ];
    for (const [args, reason] of refusals) {
      const { isError, content } = await call(args);
      expect(isError).toBe(true);
      expect(content[0]?.text).toMatch(/^Gmail read refused: /);
      expect(content[0]?.text).toContain(reason);
    }
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not retry provider errors or uncertain send outcomes", async () => {
    const { actions, callTool } = await harness();
    callTool.mockRejectedValue(new Error("timeout"));
    expect(
      await withForwardedApprovalId("test-approved", () =>
        actions.get("gmail:send")!.execute(message),
      ),
    ).toMatchObject({
      status: "error",
      error: expect.stringContaining("outcome is unknown"),
    });
    expect(callTool).toHaveBeenCalledTimes(1);
    callTool.mockResolvedValue(toolError("Gmail API returned HTTP 403."));
    expect(
      await actions.get("gmail:read")!.execute({ path: "/gmail/v1/users/me/profile" }),
    ).toMatchObject({ status: "error", error: expect.stringContaining("403") });
  });
});

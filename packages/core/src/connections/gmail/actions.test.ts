import { describe, expect, it, rs } from "@rstest/core";
import { ActionRegistryImpl } from "../../apps/actions/registry.js";
import type { ConnectionRegistry } from "../registry.js";
import { GMAIL_READ_ACTION, GMAIL_SEND_ACTION, GMAIL_TOOLS } from "./actions.js";
import { withForwardedApprovalId } from "../approved-send.js";
import { registerConnectionTools } from "../tool.js";

const message = {
  connectionId: "google-1",
  from: "guardian@example.com",
  to: ["friend@example.com"],
  subject: "Hello",
  body: "Exact body",
};
const GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.send",
];
function harness(entries?: unknown[], scopes = GMAIL_SCOPES) {
  const invoke = rs.fn().mockResolvedValue({ status: 200, data: { id: "message-1" }, headers: {} });
  const actions = new ActionRegistryImpl();
  registerConnectionTools(
    actions,
    GMAIL_TOOLS,
    {
      grantOf: async () => ({ profile: { scopes } }),
      find: () => entries ?? [{ id: "google-1", state: () => "working", act: { invoke } }],
    } as unknown as ConnectionRegistry,
    { claimApproval: async () => true },
  );
  return { actions, invoke };
}

describe("Gmail actions", () => {
  it("requires approval for every send and previews the exact typed message", async () => {
    const { actions, invoke } = harness();
    const send = actions.get(GMAIL_SEND_ACTION)!;
    expect(send.config.requiresApproval).toBe(true);
    expect(await send.preview!(message)).toMatchObject({
      kind: "generic",
      fields: [
        { label: "From", value: message.from },
        { label: "To", value: message.to[0] },
        { label: "Subject", value: message.subject },
        { label: "Body", value: message.body },
      ],
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(await send.preview!({ ...message, cc: [], bcc: [] })).toEqual(
      await send.preview!(message),
    );
    expect(await send.execute(message)).toMatchObject({ status: "error" });
    expect(
      await withForwardedApprovalId("test-approved", () => send.execute(message)),
    ).toMatchObject({
      status: "ok",
    });
    expect(invoke).toHaveBeenCalledWith({ operation: "send", input: message });
  });

  it("refuses an approval for a removed/replaced connection and invalid message inputs", async () => {
    const { actions, invoke } = harness();
    const send = actions.get(GMAIL_SEND_ACTION)!;
    for (const input of [
      { ...message, connectionId: "old-account" },
      { ...message, bcc: "hidden@example.com" },
    ]) {
      expect(await send.execute(input)).toMatchObject({ status: "error" });
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  it("reads as not connected only when no Gmail account is, not when a grant is broken", async () => {
    expect(
      await harness([]).actions.get(GMAIL_READ_ACTION)!.execute({ path: "/anything" }),
    ).toMatchObject({
      status: "error",
      error: expect.stringMatching(/^gmail_not_connected: .*"kind":"google"/),
    });
    expect(
      await harness([{ id: "broken", state: () => "broken", act: null }])
        .actions.get(GMAIL_READ_ACTION)!
        .execute({ path: "/gmail/v1/users/me/profile" }),
    ).toMatchObject({
      status: "error",
      error: expect.stringMatching(/^gmail_connection_broken: /),
    });
  });

  it("asks to connect Gmail again for a grant without Gmail read, and refuses ungranted sends", async () => {
    for (const scopes of [[], ["openid", "email", "profile"], [GMAIL_SCOPES[1]]]) {
      const { actions, invoke } = harness(undefined, scopes);
      expect(
        await actions.get(GMAIL_READ_ACTION)!.execute({ path: "/gmail/v1/users/me/profile" }),
      ).toMatchObject({ status: "error", error: expect.stringContaining("gmail_not_connected:") });
      expect(invoke).not.toHaveBeenCalled();
    }
    const { actions, invoke } = harness(undefined, [GMAIL_SCOPES[0]]);
    expect(
      await actions.get(GMAIL_READ_ACTION)!.execute({ path: "/gmail/v1/users/me/profile" }),
    ).toMatchObject({ status: "ok" });
    invoke.mockClear();
    expect(
      await withForwardedApprovalId("test-approved", () =>
        actions.get(GMAIL_SEND_ACTION)!.execute(message),
      ),
    ).toMatchObject({
      status: "error",
      error: expect.stringMatching(/^gmail_send_not_granted: .*Nothing was sent/),
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("names a missing send grant and a stale connectionId apart from a missing connection", async () => {
    const send = (scopes: string[], input = message) =>
      withForwardedApprovalId("test-approved", () =>
        harness(undefined, scopes).actions.get(GMAIL_SEND_ACTION)!.execute(input),
      );
    for (const scopes of [[GMAIL_SCOPES[0]], [GMAIL_SCOPES[1]], []]) {
      expect(await send(scopes)).toMatchObject({
        status: "error",
        error: expect.stringMatching(/^gmail_send_not_granted: /),
      });
    }
    expect(await send(GMAIL_SCOPES, { ...message, connectionId: "no-such" })).toMatchObject({
      status: "error",
      error: expect.stringMatching(/^gmail_connection_changed: /),
    });
  });

  it("rejects unknown query parameters as caller input, without blaming the connection", async () => {
    const { actions, invoke } = harness();
    expect(
      await actions
        .get(GMAIL_READ_ACTION)!
        .execute({ path: "/gmail/v1/users/me/profile", query: { access_token: "override" } }),
    ).toMatchObject({
      status: "error",
      error: expect.not.stringContaining("Check the Gmail connection"),
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("reads several headers as a list, and names the argument it refuses", async () => {
    const { actions, invoke } = harness();
    const read = actions.get(GMAIL_READ_ACTION)!;
    const path = "/gmail/v1/users/me/messages/m1";
    expect(
      await read.execute({
        path,
        query: { format: "metadata", metadataHeaders: ["From", "Subject", "Date"] },
      }),
    ).toMatchObject({ status: "ok" });
    expect(invoke).toHaveBeenCalledWith({
      operation: "read",
      input: { path, query: { format: "metadata", metadataHeaders: ["From", "Subject", "Date"] } },
    });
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
      const result = await read.execute(args);
      expect(result).toMatchObject({ status: "error" });
      const error = (result as { error: string }).error;
      expect(error.startsWith("Gmail read refused: ")).toBe(true);
      expect(error).toContain(reason);
      expect(error).not.toContain("custom headers");
    }
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("does not retry provider errors or uncertain send outcomes", async () => {
    const { actions, invoke } = harness();
    invoke.mockRejectedValue(new Error("timeout"));
    expect(
      await withForwardedApprovalId("test-approved", () =>
        actions.get(GMAIL_SEND_ACTION)!.execute(message),
      ),
    ).toMatchObject({
      status: "error",
      error: expect.stringContaining("do not automatically retry"),
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    invoke.mockResolvedValue({ status: 403, data: {}, headers: {} });
    expect(
      await actions.get(GMAIL_READ_ACTION)!.execute({ path: "/gmail/v1/users/me/profile" }),
    ).toMatchObject({ status: "error", error: expect.stringContaining("403") });
  });
});

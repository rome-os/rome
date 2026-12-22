import { afterEach, expect, it, rs } from "@rstest/core";
import { callAction } from "../../apps/actions/call-action.js";
import { createTestRome, type TestRome } from "../../test/kit/index.js";
import type { ConnectionRegistry } from "../registry.js";
import type { Act } from "../types.js";
import { createGmailActor } from "./api.js";
import { GMAIL_DOWNLOAD_ACTION, GMAIL_SEND_ACTION, GMAIL_TOOLS } from "./actions.js";
import { registerConnectionTools } from "../tool.js";
import { acting } from "../test-fixtures.js";

let rome: TestRome;
afterEach(async () => {
  rs.unstubAllGlobals();
  await rome?.cleanup();
});
const message = {
  connectionId: "google-1",
  from: "guardian@example.com",
  to: ["recipient@example.com"],
  cc: ["copy@example.org"],
  bcc: ["blind@example.org"],
  attachments: [
    { filename: "file.txt", size: 0, path: "/projects/default/file.txt", sha256: "0".repeat(64) },
  ],
  subject: "Exact subject",
  body: "Exact body\nSecond line",
};

function register(invoke: Act["invoke"]) {
  registerConnectionTools(
    rome.actionRegistry,
    GMAIL_TOOLS,
    {
      grantOf: async () => ({
        profile: {
          scopes: [
            "https://www.googleapis.com/auth/gmail.readonly",
            "https://www.googleapis.com/auth/gmail.send",
          ],
        },
      }),
      find: () => [{ id: "google-1", state: () => "working", act: { invoke } }],
    } as unknown as ConnectionRegistry,
    {
      claimApproval: (id, action, argsHash) =>
        rome.repos.approvals.claimApprovedEffect(id, action, argsHash),
    },
  );
}

it("parks every direct, nested and scheduled send before Gmail; approving sends only the stored message once", async () => {
  const invoke = rs.fn().mockResolvedValue({ status: 200, data: { id: "sent" }, headers: {} });
  const cards: unknown[] = [];
  rome = await createTestRome({
    engine: {
      onApprovalCreated: (card) => {
        cards.push(card);
      },
    },
  });
  register(invoke);
  rome.actionRegistry.register({
    config: {
      name: "test:scheduled_gmail",
      type: "custom",
      description: "scheduled send",
      complexity: "simple",
      speed: "fast",
      reliability: "high",
      sideEffects: "write",
    },
    execute: () => callAction(GMAIL_SEND_ACTION, message),
  });

  for (const name of [GMAIL_SEND_ACTION, "test:scheduled_gmail"]) {
    const pending = await rome.actionEngine.run(name, name === GMAIL_SEND_ACTION ? message : {}, {
      initiator: "routine:test",
    });
    expect(pending.status).toBe("pending_approval");
    expect(invoke).not.toHaveBeenCalled();
  }
  expect(cards).toHaveLength(2);
  expect(cards[0]).toMatchObject({
    actionName: GMAIL_SEND_ACTION,
    args: message,
    preview: {
      fields: [
        { label: "From", value: message.from },
        { label: "To", value: message.to[0] },
        { label: "Cc", value: message.cc[0] },
        { label: "Bcc", value: message.bcc[0] },
        {
          label: "Attachment",
          value: `file.txt (0 bytes)\n/projects/default/file.txt\nSHA-256: ${"0".repeat(64)}`,
        },
        { label: "Subject", value: message.subject },
        { label: "Body", value: message.body },
      ],
    },
  });
  const first = cards[0] as { approvalId: string };
  await rome.repos.approvals.resolvePending(first.approvalId, "approve", "guardian");
  await rome.approvalHandler.onApproved(first.approvalId);
  await rome.approvalHandler.onApproved(first.approvalId);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith({ operation: "send", input: message });

  const rejected = cards[1] as { approvalId: string };
  await rome.repos.approvals.resolvePending(rejected.approvalId, "reject", "guardian");
  await rome.approvalHandler.onApproved(rejected.approvalId);
  expect(invoke).toHaveBeenCalledTimes(1);
  const next = await rome.actionEngine.run(GMAIL_SEND_ACTION, { ...message, body: "Changed body" });
  expect(next.status).toBe("pending_approval");
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("forwards a downloaded Gmail part only once after approval, without putting bytes in the card", async () => {
  const cards: unknown[] = [];
  rome = await createTestRome({
    engine: {
      onApprovalCreated: (card) => {
        cards.push(card);
      },
    },
  });
  register(
    acting(
      createGmailActor(
        { material: { accessToken: "test-token" }, expiresAt: "never" },
        { connectionId: "gmail" },
      ),
    ).invoke,
  );
  const bytes = Buffer.from("test attachment: 附件");
  const data = bytes.toString("base64url");
  const request = rs
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        payload: {
          body: { size: 0 },
          parts: [
            { partId: "1", filename: "附件.txt", body: { attachmentId: "a1", size: bytes.length } },
          ],
        },
      }),
    )
    .mockResolvedValueOnce(Response.json({ data, size: bytes.length }))
    .mockResolvedValueOnce(Response.json({ emailAddress: message.from }))
    .mockResolvedValueOnce(Response.json({ id: "sent" }));
  rs.stubGlobal("fetch", request);
  const result = await rome.actionEngine.run(GMAIL_DOWNLOAD_ACTION, {
    connectionId: message.connectionId,
    messageId: "m1",
    partId: "1",
  });
  if (result.status !== "ok") throw new Error("Expected a downloaded file");
  const { filename, path, size, sha256 } = result.data as Record<string, unknown>;
  const pending = await rome.actionEngine.run(GMAIL_SEND_ACTION, {
    ...message,
    attachments: [{ filename, path, size, sha256 }],
  });
  if (pending.status !== "pending_approval") throw new Error("Expected approval");
  expect(cards).toHaveLength(1);
  expect(JSON.stringify(cards)).toContain("附件.txt");
  expect(JSON.stringify(cards)).not.toContain(data);
  expect(request).toHaveBeenCalledTimes(2);
  const id = pending.approval.approvalId;
  await rome.repos.approvals.resolvePending(id, "approve", "guardian");
  await rome.approvalHandler.onApproved(id);
  await rome.approvalHandler.onApproved(id);
  expect(request.mock.calls.map(([url, init]) => init.method + " " + url.pathname)).toEqual([
    "GET /gmail/v1/users/me/messages/m1",
    "GET /gmail/v1/users/me/messages/m1/attachments/a1",
    "GET /gmail/v1/users/me/profile",
    "POST /upload/gmail/v1/users/me/messages/send",
  ]);
  const raw = request.mock.calls[3][1].body;
  expect(raw).toContain("Cc: copy@example.org\r\nBcc: blind@example.org");
  expect(raw).toContain(bytes.toString("base64"));
  expect(raw).not.toContain(String(path));
});

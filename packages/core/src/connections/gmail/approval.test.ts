import { afterEach, expect, it, rs } from "@rstest/core";
import { callAction } from "../../apps/actions/call-action.js";
import { hashArgs } from "../../apps/actions/replay.js";
import { createTestRome, type TestRome } from "../../test/kit/index.js";
import { mailAccount } from "../mail-test-account.js";

let rome: TestRome;
let account: Awaited<ReturnType<typeof mailAccount>>;
afterEach(async () => {
  rs.unstubAllGlobals();
  account?.close();
  await rome?.cleanup();
});
const FROM = "guardian@example.com";
const message = {
  from: FROM,
  to: ["recipient@example.com"],
  cc: ["copy@example.org"],
  bcc: ["blind@example.org"],
  subject: "Exact subject",
  body: "Exact body\nSecond line",
};

/** A Rome with one Gmail account, whose approvals are the real ones. */
async function setup() {
  const cards: Record<string, unknown>[] = [];
  account = await mailAccount(
    "google",
    [
      "https://www.googleapis.com/auth/gmail.readonly",
      "https://www.googleapis.com/auth/gmail.send",
    ],
    (id, { service, account: on, tool, args }, card) =>
      rome.repos.approvals.claimApprovedEffect(id, `${service}:${tool}`, hashArgs(args), {
        account: on,
        card: { kind: "generic", ...card },
      }),
  );
  rome = await createTestRome({
    engine: {
      onApprovalCreated: (card) => {
        cards.push(card as unknown as Record<string, unknown>);
      },
    },
  });
  rome.actionRegistry.provide(account.connectionActions);
  const fetch = rs.fn(async (url: URL, _init?: RequestInit) =>
    url.pathname.endsWith("/profile")
      ? Response.json({ emailAddress: FROM })
      : Response.json({ id: "sent" }),
  );
  rs.stubGlobal("fetch", fetch);
  const sent = () =>
    fetch.mock.calls.flatMap(([url, init]) =>
      url.pathname.endsWith("/send") ? [String(init!.body)] : [],
    );
  return { cards, fetch, sent };
}

it("parks every direct, nested and scheduled send before Gmail; approving sends only the stored message once", async () => {
  const { cards, fetch, sent } = await setup();
  const attachment = {
    filename: "file.txt",
    size: 0,
    path: "/projects/default/file.txt",
    sha256: "0".repeat(64),
  };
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
    execute: () => callAction("gmail:send", { ...message, attachments: [attachment] }),
  });
  for (const [name, args] of [
    ["gmail:send", message],
    ["test:scheduled_gmail", {}],
  ] as const) {
    const pending = await rome.actionEngine.run(name, args, { initiator: "routine:test" });
    expect(pending.status).toBe("pending_approval");
  }
  expect(fetch).not.toHaveBeenCalled();
  expect(cards).toHaveLength(2);
  expect(cards[1]).toMatchObject({
    actionName: "gmail:send",
    preview: {
      fields: [
        { label: "From", value: FROM },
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
  expect(sent()).toHaveLength(1);
  const raw = Buffer.from(JSON.parse(sent()[0]!).raw, "base64url").toString();
  expect(raw).toContain(`From: ${FROM}\r\nTo: ${message.to[0]}`);

  const rejected = cards[1] as { approvalId: string };
  await rome.repos.approvals.resolvePending(rejected.approvalId, "reject", "guardian");
  await rome.approvalHandler.onApproved(rejected.approvalId);
  const next = await rome.actionEngine.run("gmail:send", { ...message, body: "Changed body" });
  expect(next.status).toBe("pending_approval");
  expect(sent()).toHaveLength(1);
});

it("sends neither of two sends approved at once whose from is not the mailbox's address", async () => {
  const { cards, fetch, sent } = await setup();
  const wrong = "renamed@example.com";
  for (const _ of [1, 2]) await rome.actionEngine.run("gmail:send", { ...message, from: wrong });
  expect(cards[1]).toMatchObject({
    preview: { fields: expect.arrayContaining([{ label: "From", value: wrong }]) },
  });
  await Promise.all(
    cards.map(async (card) => {
      const { approvalId } = card as { approvalId: string };
      await rome.repos.approvals.resolvePending(approvalId, "approve", "guardian");
      await rome.approvalHandler.onApproved(approvalId);
    }),
  );
  // Each asked whose mailbox it is, and went no further.
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(sent()).toEqual([]);
});

it("forwards a downloaded Gmail part only once after approval, without putting bytes in the card", async () => {
  const { cards } = await setup();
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
    .mockResolvedValueOnce(Response.json({ emailAddress: FROM }))
    .mockResolvedValueOnce(Response.json({ id: "sent" }));
  rs.stubGlobal("fetch", request);
  const result = await rome.actionEngine.run("gmail:download", {
    messageId: "m1",
    partId: "1",
  });
  if (result.status !== "ok") throw new Error("Expected a downloaded file");
  const { filename, path, size, sha256 } = result.data as Record<string, unknown>;
  const pending = await rome.actionEngine.run("gmail:send", {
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

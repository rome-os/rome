import { hashArgs } from "../actions/replay.js";
import { describe, it, expect, beforeEach, afterEach } from "@rstest/core";
import { createTestDb, type TestDb } from "../../test/db.js";
import { ApprovalsRepository } from "./approvals.js";
import { approvals } from "../../db/schema.js";

describe("ApprovalsRepository", () => {
  let testDb: TestDb;
  let repo: ApprovalsRepository;

  beforeEach(() => {
    testDb = createTestDb();
    repo = new ApprovalsRepository(testDb.db);
  });

  afterEach(() => {
    testDb.close();
  });

  it("holdsSession() is true while an approval of the session waits or runs, and false once it ends", async () => {
    const id = await repo.create({
      type: "action_execution",
      requestedBy: "agent",
      description: "Send the mail",
      payload: { sessionId: "runtime-1" },
    });
    expect(await repo.holdsSession("runtime-1")).toBe(true);
    expect(await repo.holdsSession("runtime-2")).toBe(false);

    await repo.resolvePending(id, "approve", "guardian");
    await repo.claimExecution(id);
    expect(await repo.holdsSession("runtime-1")).toBe(true);

    await repo.markExecuted(id);
    expect(await repo.holdsSession("runtime-1")).toBe(false);
  });

  it("holdsSession() holds for a pending approval younger than a day, and not for an older one", async () => {
    const asked = new Date("2026-11-09T12:00:00Z");
    await repo.create({
      type: "action_execution",
      requestedBy: "agent",
      description: "Send the mail",
      payload: { sessionId: "runtime-1" },
    });
    await testDb.db.update(approvals).set({ createdAt: asked });
    const hoursLater = (hours: number) => new Date(asked.getTime() + hours * 60 * 60 * 1000);

    expect(await repo.holdsSession("runtime-1", hoursLater(23))).toBe(true);
    expect(await repo.holdsSession("runtime-1", hoursLater(25))).toBe(false);
  });

  it("holdsSession() stops holding for an execution a crash left running, a day after approval", async () => {
    const id = await repo.create({
      type: "action_execution",
      requestedBy: "agent",
      description: "Send the mail",
      payload: { sessionId: "runtime-1" },
    });
    await repo.resolvePending(id, "approve", "guardian");
    await repo.claimExecution(id);
    const approved = (await repo.findById(id))!.resolvedAt!;
    const hoursLater = (hours: number) => new Date(approved.getTime() + hours * 60 * 60 * 1000);

    expect(await repo.holdsSession("runtime-1", hoursLater(1))).toBe(true);
    expect(await repo.holdsSession("runtime-1", hoursLater(25))).toBe(false);
  });

  it("create() inserts approval with pending status", async () => {
    const id = await repo.create({
      type: "outgoing_message",
      requestedBy: "sentinel",
      description: "Add new person: Alice",
      payload: { personId: "p-1", displayName: "Alice" },
    });

    expect(id).toBeDefined();
    const approval = await repo.findById(id);
    expect(approval).not.toBeNull();
    expect(approval!.status).toBe("pending");
    expect(approval!.type).toBe("outgoing_message");
    expect(approval!.requestedBy).toBe("sentinel");
  });

  it("create() tells the created listeners about the stored approval, until they unsubscribe", async () => {
    const seen: Array<{ id: string; status: string; description: string; payload: unknown }> = [];
    const unsubscribe = repo.onCreated((approval) => seen.push(approval));
    const id = await repo.create({
      type: "outgoing_message",
      requestedBy: "sentinel",
      description: "Add new person: Alice",
      payload: { channelContext: { threadId: "chat-1" } },
    });
    expect(seen).toEqual([
      {
        id,
        type: "outgoing_message",
        status: "pending",
        description: "Add new person: Alice",
        payload: { channelContext: { threadId: "chat-1" } },
        threadId: "chat-1",
      },
    ]);
    // The row is stored by the time the listener runs, its chat kept apart.
    expect((await repo.findById(id))?.threadId).toBe("chat-1");
    unsubscribe();
    await repo.create({ type: "outgoing_message", requestedBy: "x", description: "y" });
    expect(seen).toHaveLength(1);
  });

  it("lists one chat's approvals by its thread, and none asked in no chat", async () => {
    const asked = (threadId?: string) =>
      repo.create({
        type: "outgoing_message",
        requestedBy: "x",
        description: "y",
        ...(threadId ? { payload: { channelContext: { threadId } } } : {}),
      });
    const mine = await asked("chat-1");
    await asked("chat-2");
    await asked();
    expect((await repo.listInThread("chat-1", "pending")).map((row) => row.id)).toEqual([mine]);
    await repo.resolvePending(mine, "reject", "guardian");
    expect(await repo.listInThread("chat-1", "pending")).toEqual([]);
    expect((await repo.listInThread("chat-1")).map((row) => row.id)).toEqual([mine]);
  });

  // An app compiled against an older SDK reaches create() with an unchecked
  // string, so the type union alone does not close this.
  it("create() rejects a lifecycle no resolver recognises", async () => {
    await expect(
      repo.create({
        type: "sensitive_message" as never,
        requestedBy: "some-app",
        description: "Send a message",
      }),
    ).rejects.toThrow(/Unknown approval type/);

    expect(await repo.findPending()).toHaveLength(0);
  });

  it("findPending() returns only pending approvals", async () => {
    const id1 = await repo.create({
      type: "outgoing_message",
      requestedBy: "sentinel",
      description: "Add Alice",
    });
    await repo.create({
      type: "action_execution",
      requestedBy: "assistant",
      description: "Run command",
    });

    await repo.resolvePending(id1, "approve", "test-guardian");

    const pending = await repo.findPending();
    expect(pending).toHaveLength(1);
    expect(pending[0].type).toBe("action_execution");
  });

  it("resolvePending(approve) sets status=approved and resolvedAt/resolvedBy", async () => {
    const id = await repo.create({
      type: "outgoing_message",
      requestedBy: "sentinel",
      description: "Add Bob",
    });

    await repo.resolvePending(id, "approve", "admin-user");

    const approval = await repo.findById(id);
    expect(approval!.status).toBe("approved");
    expect(approval!.resolvedBy).toBe("admin-user");
    expect(approval!.resolvedAt).toBeInstanceOf(Date);
  });

  it("resolvePending(reject) sets status=rejected and resolvedAt/resolvedBy", async () => {
    const id = await repo.create({
      type: "outgoing_message",
      requestedBy: "sentinel",
      description: "Add Charlie",
    });

    await repo.resolvePending(id, "reject", "admin-user");

    const approval = await repo.findById(id);
    expect(approval!.status).toBe("rejected");
    expect(approval!.resolvedBy).toBe("admin-user");
    expect(approval!.resolvedAt).toBeInstanceOf(Date);
  });

  it("findById() returns approval with full payload", async () => {
    const payload = {
      personId: "p-1",
      displayName: "Diana",
      channels: ["telegram", "slack"],
    };
    const id = await repo.create({
      type: "outgoing_message",
      requestedBy: "sentinel",
      description: "Add Diana",
      payload,
    });

    const approval = await repo.findById(id);
    expect(approval).not.toBeNull();
    expect(approval!.payload).toEqual(payload);
  });

  it("resolvePending() atomically resolves pending action_execution and queues execution", async () => {
    const id = await repo.create({
      type: "action_execution",
      requestedBy: "assistant",
      description: "Execute sensitive action",
      payload: { actionName: "send_message" },
    });

    const result = await repo.resolvePending(id, "approve", "guardian-user");
    expect(result.outcome).toBe("resolved");
    if (result.outcome !== "resolved") return;
    expect(result.approval.status).toBe("approved");
    expect(result.approval.resolvedBy).toBe("guardian-user");
    expect(result.approval.executionState).toBe("queued");
    expect(result.approval.executionError).toBeNull();
  });

  it("resolvePending() returns already_resolved on second resolve attempt", async () => {
    const id = await repo.create({
      type: "action_execution",
      requestedBy: "assistant",
      description: "Execute once",
    });
    await repo.resolvePending(id, "approve", "test-guardian");

    const second = await repo.resolvePending(id, "reject", "test-guardian");
    expect(second.outcome).toBe("already_resolved");
  });

  it("claimApprovedEffect() covers only the call whose card the guardian saw", async () => {
    const args = { to: "wei@example.com" };
    const card = (from: string) => ({ kind: "generic" as const, title: "Send", summary: from });
    const id = await repo.create({
      type: "action_execution",
      requestedBy: "agent",
      description: "Send the mail",
      payload: {
        actionName: "gmail:send",
        account: "ann@example.com",
        args: { ...args, __triggerPayload: { at: "now" } },
        preview: card("ann@example.com"),
      },
    });
    await repo.resolvePending(id, "approve", "guardian");
    await repo.claimExecution(id);
    const claim = (from: string, account = "ann@example.com") =>
      repo.claimApprovedEffect(id, "gmail:send", hashArgs(args), { account, card: card(from) });
    expect(await claim("ann.new@example.com")).toBe(false);
    expect(await claim("ann@example.com", "bob@example.com")).toBe(false);
    expect(await repo.claimApprovedEffect(id, "gmail:send", hashArgs(args))).toBe(false);
    expect(await claim("ann@example.com")).toBe(true);
    expect(await claim("ann@example.com")).toBe(false);
  });

  it("claimExecution() claims exactly once and moves queued -> running", async () => {
    const id = await repo.create({
      type: "action_execution",
      requestedBy: "assistant",
      description: "Claim me",
    });
    await repo.resolvePending(id, "approve", "test-guardian");

    const first = await repo.claimExecution(id);
    const second = await repo.claimExecution(id);

    expect(first).toBe(true);
    expect(second).toBe(false);
    const approval = await repo.findById(id);
    expect(approval!.executionState).toBe("running");
  });

  it("claimExecution() rejects idle (non-queued) approvals", async () => {
    const id = await repo.create({
      type: "action_execution",
      requestedBy: "assistant",
      description: "Not queued",
      status: "approved",
    });

    const claimed = await repo.claimExecution(id);
    expect(claimed).toBe(false);

    const approval = await repo.findById(id);
    expect(approval!.executionState).toBe("idle");
  });

  it("markExecuted() sets succeeded state and executedAt", async () => {
    const id = await repo.create({
      type: "action_execution",
      requestedBy: "assistant",
      description: "Finish me",
    });
    await repo.resolvePending(id, "approve", "test-guardian");
    await repo.claimExecution(id);

    await repo.markExecuted(id);

    const approval = await repo.findById(id);
    expect(approval!.executionState).toBe("succeeded");
    expect(approval!.executionError).toBeNull();
    expect(approval!.executedAt).toBeInstanceOf(Date);
  });

  it("retryFailedExecution() re-queues failed approved action executions", async () => {
    const id = await repo.create({
      type: "action_execution",
      requestedBy: "assistant",
      description: "Retry me",
    });
    await repo.resolvePending(id, "approve", "test-guardian");
    await repo.claimExecution(id);
    await repo.markExecutionFailed(id, "network timeout");

    const retry = await repo.retryFailedExecution(id);
    expect(retry.outcome).toBe("queued");
    if (retry.outcome !== "queued") return;
    expect(retry.approval.executionState).toBe("queued");
    expect(retry.approval.executionError).toBeNull();
    expect(retry.approval.executedAt).toBeNull();
  });

  it("retryFailedExecution() rejects non-failed approvals", async () => {
    const id = await repo.create({
      type: "action_execution",
      requestedBy: "assistant",
      description: "Already succeeded",
    });
    await repo.resolvePending(id, "approve", "test-guardian");
    await repo.claimExecution(id);
    await repo.markExecuted(id);

    const retry = await repo.retryFailedExecution(id);
    expect(retry.outcome).toBe("not_retryable");
  });

  // findActiveRootExecutionIds — pending approvals persist indefinitely
  describe("findActiveRootExecutionIds", () => {
    async function insertApprovalRow(row: {
      id: string;
      status: "pending" | "approved" | "rejected" | "auto_approved";
      executionState: "idle" | "queued" | "running" | "succeeded" | "failed";
      rootExecutionId: string;
      createdAt: Date;
    }) {
      await testDb.db.insert(approvals).values({
        id: row.id,
        type: "action_execution",
        status: row.status,
        executionState: row.executionState,
        requestedBy: "main",
        description: `seeded approval ${row.id}`,
        payload: { rootExecutionId: row.rootExecutionId },
        createdAt: row.createdAt,
      });
    }

    it("includes a 30-day-old pending approval (no time-based auto-reject)", async () => {
      const thirtyDaysAgo = new Date(Date.now() - 30 * 86400000);
      await insertApprovalRow({
        id: "ancient-pending",
        status: "pending",
        executionState: "idle",
        rootExecutionId: "exec-ancient",
        createdAt: thirtyDaysAgo,
      });

      const ids = await repo.findActiveRootExecutionIds();
      expect(ids).toContain("exec-ancient");
    });

    it("includes a 365-day-old pending approval", async () => {
      const oneYearAgo = new Date(Date.now() - 365 * 86400000);
      await insertApprovalRow({
        id: "year-old-pending",
        status: "pending",
        executionState: "idle",
        rootExecutionId: "exec-year-old",
        createdAt: oneYearAgo,
      });

      const ids = await repo.findActiveRootExecutionIds();
      expect(ids).toContain("exec-year-old");
    });

    it("excludes approvals that succeeded (terminal state) even when recent", async () => {
      await insertApprovalRow({
        id: "fresh-succeeded",
        status: "approved",
        executionState: "succeeded",
        rootExecutionId: "exec-succeeded",
        createdAt: new Date(),
      });

      const ids = await repo.findActiveRootExecutionIds();
      expect(ids).not.toContain("exec-succeeded");
    });

    it("excludes rejected approvals", async () => {
      await insertApprovalRow({
        id: "fresh-rejected",
        status: "rejected",
        executionState: "idle",
        rootExecutionId: "exec-rejected",
        createdAt: new Date(),
      });

      const ids = await repo.findActiveRootExecutionIds();
      expect(ids).not.toContain("exec-rejected");
    });

    it("includes approved approvals stuck in non-terminal execution states (queued/running/failed)", async () => {
      await insertApprovalRow({
        id: "queued",
        status: "approved",
        executionState: "queued",
        rootExecutionId: "exec-queued",
        createdAt: new Date(),
      });
      await insertApprovalRow({
        id: "running",
        status: "approved",
        executionState: "running",
        rootExecutionId: "exec-running",
        createdAt: new Date(),
      });
      await insertApprovalRow({
        id: "failed",
        status: "approved",
        executionState: "failed",
        rootExecutionId: "exec-failed",
        createdAt: new Date(),
      });

      const ids = await repo.findActiveRootExecutionIds();
      expect(ids).toEqual(expect.arrayContaining(["exec-queued", "exec-running", "exec-failed"]));
    });
  });
});

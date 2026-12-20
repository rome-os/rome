import { createHash } from "node:crypto";
import { describe, expect, it, rs } from "@rstest/core";
import { eq } from "drizzle-orm";
import type { ChatId } from "@rome-os/app-runtime";
import { ActionEngine } from "../apps/actions/engine.js";
import { sendApprovalCard } from "../apps/actions/approval-card.js";
import { ActionRegistryImpl } from "../apps/actions/registry.js";
import { AppConnectionAccessRepository } from "./app-connection-access.js";
import { appConnectionInvocations } from "../db/schema.js";
import { createActionEngineRepos, createTestDb } from "../test/db.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import { ConnectionRegistry } from "./registry.js";
import type { ConnectionDescriptor, OperationCall, OperationDescriptor } from "./types.js";
import { AppConnectionBroker, retireConnectionApprovals } from "./app-connections.js";

const operations: readonly OperationDescriptor[] = [
  {
    name: "documents.get",
    description: "Read one document.",
    inputSchema: {
      type: "object",
      properties: { workspaceId: { type: "string" }, documentId: { type: "string" } },
      required: ["workspaceId", "documentId"],
      additionalProperties: false,
    },
    appAccess: {
      sideEffects: "read-only",
      approvalPreview: {
        summary: "Read a document.",
        fields: [
          { label: "Workspace", inputPointer: "/workspaceId" },
          { label: "Document ID", inputPointer: "/documentId" },
        ],
      },
    },
  },
  {
    name: "documents.create",
    description: "Create one document.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        title: { type: "string" },
        body: { type: "string" },
      },
      required: ["workspaceId", "title", "body"],
      additionalProperties: false,
    },
    appAccess: {
      sideEffects: "write",
      approvalPreview: {
        summary: "Create a document.",
        fields: [
          { label: "Workspace", inputPointer: "/workspaceId" },
          { label: "Title", inputPointer: "/title" },
        ],
      },
    },
  },
  {
    name: "raw.http",
    description: "Core-only raw request.",
    inputSchema: { type: "object" },
  },
];

function harness(
  options: {
    invokeLimit?: number;
    rateWindowMs?: number;
    now?: () => number;
    operations?: readonly OperationDescriptor[];
    isReady?: () => boolean;
    isAppActive?: (appId: string) => boolean;
  } = {},
) {
  const { db, close } = createTestDb();
  const invocations: Array<{ connectionId: string; call: OperationCall }> = [];
  const actorOperations = options.operations ?? operations;
  const descriptor: ConnectionDescriptor = {
    connectionKind: "fake-docs",
    grant: "account",
    auth: {
      async obtain() {
        throw new Error("not used");
      },
      async renew(credential) {
        return credential;
      },
    },
    reviveProfile: (profile) => ({
      displayName: String(profile.displayName),
      handle: undefined,
      email: undefined,
      avatarUrl: undefined,
    }),
    capabilities: {
      actor: {
        operations: actorOperations,
        build(_credential, kit) {
          return {
            operations: () => actorOperations,
            async invoke(call) {
              invocations.push({ connectionId: kit.connectionId, call });
              if ((call.input as { title?: string })?.title === "uncertain") {
                throw new Error("socket closed after send");
              }
              if ((call.input as { title?: string })?.title === "huge-output") {
                return { value: "x".repeat(1024 * 1024 + 1) };
              }
              if ((call.input as { documentId?: string })?.documentId === "typed-output") {
                return { fetchedAt: new Date("2026-10-26T00:00:00.000Z") };
              }
              return { secretResult: "not-for-audit", operation: call.operation };
            },
          };
        },
      },
    },
  };
  const registry = new ConnectionRegistry({
    repository: new DrizzleConnectionsRepository(db),
  });
  registry.register(descriptor);
  const access = new AppConnectionAccessRepository(db);
  const actionRegistry = new ActionRegistryImpl();
  const approvalRequests: Array<{ preview?: unknown }> = [];
  const approvalMessages: unknown[] = [];
  const engineRepos = createActionEngineRepos(db);
  const engine = new ActionEngine(actionRegistry, engineRepos, {
    processRole: "worker",
    onApprovalCreated: async (request) => {
      approvalRequests.push(request);
      await sendApprovalCard(
        {
          list: async () => [{ name: "webchat", sendable: true }],
          send: async (_channel: string, chatId: ChatId, message: unknown) => {
            approvalMessages.push(message);
            return { messageId: "approval-message", chatId };
          },
        } as never,
        request,
      );
    },
  });
  const broker = new AppConnectionBroker(registry, access, engine, options);
  broker.registerActions(actionRegistry);
  return {
    db,
    close,
    registry,
    access,
    actionRegistry,
    approvals: engineRepos.approvals,
    journal: engineRepos.journal,
    engine,
    broker,
    invocations,
    approvalRequests,
    approvalMessages,
  };
}

async function connect(h: ReturnType<typeof harness>, label: string, another = false) {
  const connection = another
    ? await h.registry.connectAnother("fake-docs", label)
    : await h.registry.connect("fake-docs", label);
  await h.registry.giveGrant(
    "fake-docs",
    connection.id,
    "account",
    { material: { token: `${label}-token` }, expiresAt: "never" },
    { displayName: label },
  );
  return connection;
}

describe("App connection broker", () => {
  it("stays unavailable until startup reconciliation succeeds", async () => {
    let ready = false;
    const h = harness({ isReady: () => ready });
    try {
      const connection = await connect(h, "docs");
      const facade = h.broker.forApp("app-a");
      await expect(facade.list()).rejects.toMatchObject({
        detail: { code: "capability_unavailable", retryable: false },
      });
      await expect(
        facade.invoke({
          connectionId: connection.id,
          identity: "account",
          operation: "documents.get",
          input: { workspaceId: "one", documentId: "doc" },
        }),
      ).rejects.toMatchObject({ detail: { code: "capability_unavailable" } });
      expect(h.invocations).toHaveLength(0);

      ready = true;
      expect((await facade.list()).connections).toHaveLength(1);
    } finally {
      h.close();
    }
  });

  it("lets every App use every connection, with no grant", async () => {
    const h = harness();
    try {
      const first = await connect(h, "first");
      const second = await connect(h, "second", true);
      for (const appId of ["app-a", "app-b"]) {
        const facade = h.broker.forApp(appId);
        expect((await facade.list()).connections.map((entry) => entry.connectionId).sort()).toEqual(
          [first.id, second.id].sort(),
        );
        for (const connection of [first, second]) {
          expect(
            await facade.invoke({
              connectionId: connection.id,
              identity: "account",
              operation: "documents.get",
              input: { workspaceId: "one", documentId: "doc" },
            }),
          ).toMatchObject({ status: "ok", data: { operation: "documents.get" } });
        }
      }
      expect(h.invocations.map((entry) => entry.connectionId)).toEqual([
        first.id,
        second.id,
        first.id,
        second.id,
      ]);
    } finally {
      h.close();
    }
  });

  it("runs a write without approval and never repeats it for the same requestId", async () => {
    const h = harness();
    try {
      const connection = await connect(h, "docs");
      const request = {
        connectionId: connection.id,
        identity: "account",
        operation: "documents.create",
        requestId: "request-direct-write",
        input: { workspaceId: "one", title: "Direct", body: "body" },
      } as const;
      const first = await h.broker.forApp("app-a").invoke(request);
      expect(first).toMatchObject({ status: "ok", data: { operation: "documents.create" } });
      expect(await h.broker.forApp("app-a").invoke(request)).toMatchObject({
        status: "duplicate",
        outcome: "succeeded",
      });
      expect(h.approvalRequests).toHaveLength(0);
      expect(h.invocations).toHaveLength(1);
    } finally {
      h.close();
    }
  });

  it("offers a write that declares no approval preview", async () => {
    const h = harness({
      operations: [
        {
          name: "notes.append",
          description: "Append a note.",
          inputSchema: { type: "object" },
          appAccess: { sideEffects: "write" },
        },
      ],
    });
    try {
      const connection = await connect(h, "notes");
      const facade = h.broker.forApp("app-a");
      expect((await facade.list()).connections).toHaveLength(1);
      expect(
        await facade.invoke({
          connectionId: connection.id,
          identity: "account",
          operation: "notes.append",
          requestId: "request-note-append",
          input: {},
        }),
      ).toMatchObject({ status: "ok" });
      expect(h.invocations).toHaveLength(1);
    } finally {
      h.close();
    }
  });

  it("hides a connection that offers Apps no operations", async () => {
    const h = harness({ operations: operations.filter((entry) => !entry.appAccess) });
    try {
      const connection = await connect(h, "core-only");
      const facade = h.broker.forApp("app-a");
      expect((await facade.list()).connections).toEqual([]);
      await expect(
        facade.describe({ connectionId: connection.id, identity: "account" }),
      ).rejects.toMatchObject({ detail: { code: "capability_unavailable" } });
    } finally {
      h.close();
    }
  });

  it("fails an old approval replay for a write that recovery already ended", async () => {
    const h = harness();
    try {
      const connection = await connect(h, "docs");
      h.access.createOrGetInvocation({
        id: "legacy-write",
        appId: "app-a",
        connectionId: connection.id,
        identity: "account",
        operation: "documents.create",
        requestIdHash: createHash("sha256").update("legacy").digest("hex"),
        inputHash: createHash("sha256").update("legacy-input").digest("hex"),
        input: { workspaceId: "one", title: "Legacy", body: "private" },
        sideEffects: "write",
        accessRevision: 0,
      });
      await h.access.transitionInvocation(
        "legacy-write",
        ["ready"],
        "failed",
        "capability_unavailable",
      );

      await expect(
        h.engine.run(
          "core:app_connection_write",
          { invocationId: "legacy-write" },
          { executionId: "legacy-replay", initiator: "app:app-a", callerAppId: "app-a" },
        ),
      ).rejects.toThrow("no longer runnable");
      expect(h.invocations).toHaveLength(0);
    } finally {
      h.close();
    }
  });

  it("refuses a context the App kept after it was disabled or removed", async () => {
    let active = true;
    const h = harness({ isAppActive: () => active });
    try {
      const connection = await connect(h, "docs");
      const facade = h.broker.forApp("app-a");
      expect((await facade.list()).connections).toHaveLength(1);

      active = false;
      await expect(facade.list()).rejects.toMatchObject({
        detail: { code: "capability_unavailable" },
      });
      await expect(
        facade.invoke({
          connectionId: connection.id,
          identity: "account",
          operation: "documents.create",
          requestId: "after-removal",
          input: { workspaceId: "one", title: "Late", body: "body" },
        }),
      ).rejects.toMatchObject({ detail: { code: "capability_unavailable" } });
      expect(h.invocations).toHaveLength(0);
    } finally {
      h.close();
    }
  });

  it("keeps a read result from an App disabled while the provider answered", async () => {
    // The App counts as active until the provider has been called.
    const state: { h?: ReturnType<typeof harness> } = {};
    const h = harness({ isAppActive: () => (state.h?.invocations.length ?? 0) === 0 });
    state.h = h;
    try {
      const connection = await connect(h, "docs");
      await expect(
        h.broker.forApp("app-a").invoke({
          connectionId: connection.id,
          identity: "account",
          operation: "documents.get",
          input: { workspaceId: "one", documentId: "doc" },
        }),
      ).rejects.toMatchObject({ detail: { code: "capability_unavailable" } });
      expect(h.invocations).toHaveLength(1);
    } finally {
      h.close();
    }
  });

  it("fails an old approval replay whose invocation cleanup already removed", async () => {
    const h = harness();
    try {
      await expect(
        h.engine.run(
          "core:app_connection_write",
          { invocationId: "pruned-write" },
          { executionId: "pruned-replay", initiator: "app:app-a", callerAppId: "app-a" },
        ),
      ).rejects.toThrow("no longer runnable");
      expect(h.invocations).toHaveLength(0);
    } finally {
      h.close();
    }
  });

  it("turns down connection approvals left pending from before calls ran without approval", async () => {
    const h = harness();
    try {
      const write = await h.approvals.create({
        type: "action_execution",
        requestedBy: "app-a",
        description: "Create a document.",
        payload: { actionName: "core:app_connection_write", args: { invocationId: "old" } },
      });
      const read = await h.approvals.create({
        type: "action_execution",
        requestedBy: "app-a",
        description: "Read a document.",
        payload: {
          actionName: "core:app_connection_read_with_approval",
          args: { invocationId: "old-read" },
        },
      });
      const other = await h.approvals.create({
        type: "action_execution",
        requestedBy: "app-a",
        description: "Something else.",
        payload: { actionName: "app-a:send", args: {} },
      });

      expect(await retireConnectionApprovals(h.approvals)).toBe(2);

      expect((await h.approvals.findById(write))?.status).toBe("rejected");
      expect((await h.approvals.findById(read))?.status).toBe("rejected");
      expect((await h.approvals.findById(other))?.status).toBe("pending");
    } finally {
      h.close();
    }
  });

  it("answers a rejected requestId as a failed duplicate with a code the SDK knows", async () => {
    const h = harness();
    try {
      const connection = await connect(h, "docs");
      const request = {
        connectionId: connection.id,
        identity: "account",
        operation: "documents.create",
        requestId: "request-rejected",
        input: { workspaceId: "one", title: "Rejected", body: "body" },
      } as const;
      h.access.createOrGetInvocation({
        id: "rejected-write",
        appId: "app-a",
        connectionId: connection.id,
        identity: "account",
        operation: "documents.create",
        requestIdHash: createHash("sha256").update(request.requestId).digest("hex"),
        inputHash: createHash("sha256")
          .update(JSON.stringify({ body: "body", title: "Rejected", workspaceId: "one" }))
          .digest("hex"),
        input: request.input,
        sideEffects: "write",
        accessRevision: 0,
      });
      // A row written before approvals were removed, with a code the SDK no longer has.
      h.db
        .update(appConnectionInvocations)
        .set({ status: "rejected", errorCode: "access_denied" })
        .where(eq(appConnectionInvocations.id, "rejected-write"))
        .run();

      expect(await h.broker.forApp("app-a").invoke(request)).toEqual({
        status: "duplicate",
        executionId: "rejected-write",
        outcome: "failed",
        errorCode: "capability_unavailable",
      });
      expect(h.invocations).toHaveLength(0);
    } finally {
      h.close();
    }
  });

  it("shows every App-accessible operation without exposing Core-only operations", async () => {
    const h = harness();
    try {
      const connection = await connect(h, "docs");
      const page = await h.broker.forApp("app-a").operations({
        connectionId: connection.id,
        identity: "account",
      });
      expect(page.operations).toEqual([
        expect.objectContaining({ name: "documents.create", sideEffects: "write" }),
        expect.objectContaining({ name: "documents.get", sideEffects: "read-only" }),
      ]);
      expect(page.operations.some((operation) => operation.name === "raw.http")).toBe(false);
    } finally {
      h.close();
    }
  });

  it("validates input against the operation schema", async () => {
    const h = harness();
    try {
      const connection = await connect(h, "docs");
      const facade = h.broker.forApp("app-a");
      await expect(
        facade.invoke({
          connectionId: connection.id,
          identity: "account",
          operation: "documents.get",
          input: { documentId: "doc-1" },
        }),
      ).rejects.toMatchObject({ detail: { code: "invalid_input" } });
      await expect(
        facade.invoke({
          connectionId: connection.id,
          identity: "account",
          operation: "documents.get",
          input: { workspaceId: { hidden: "allowed" }, documentId: "doc-1" },
        }),
      ).rejects.toMatchObject({ detail: { code: "invalid_input" } });
      expect(h.invocations).toHaveLength(0);
    } finally {
      h.close();
    }
  });

  it("preserves provider toJSON values in read results", async () => {
    const h = harness();
    try {
      const connection = await connect(h, "docs");

      await expect(
        h.broker.forApp("app-a").invoke({
          connectionId: connection.id,
          identity: "account",
          operation: "documents.get",
          input: { workspaceId: "one", documentId: "typed-output" },
        }),
      ).resolves.toMatchObject({
        status: "ok",
        data: { fetchedAt: "2026-10-26T00:00:00.000Z" },
      });
    } finally {
      h.close();
    }
  });

  it("forwards only allowed origin context into the Action engine", async () => {
    const h = harness();
    try {
      const connection = await connect(h, "docs");
      const run = rs.spyOn(h.engine, "run");
      await h.broker.invoke(
        "app-a",
        {
          connectionId: connection.id,
          identity: "account",
          operation: "documents.get",
          input: { workspaceId: "one", documentId: "doc-1" },
        },
        {
          sessionId: "session-1",
          replayJournal: [{ status: "pending_approval" }],
          replayRootExecutionId: "forged-root",
        } as never,
      );

      expect(run.mock.calls[0]![2]).toMatchObject({
        executionId: run.mock.calls[0]![1].invocationId,
        sessionId: "session-1",
        initiator: "app:app-a",
        callerAppId: "app-a",
      });
      expect(run.mock.calls[0]![2]).not.toHaveProperty("replayJournal");
      expect(run.mock.calls[0]![2]).not.toHaveProperty("replayRootExecutionId");
    } finally {
      h.close();
    }
  });

  it("rate-limits invocations per App and resets the bounded window", async () => {
    let now = 1_000;
    const h = harness({ invokeLimit: 1, rateWindowMs: 500, now: () => now });
    try {
      const connection = await connect(h, "docs");
      const facade = h.broker.forApp("app-a");
      const input = {
        connectionId: connection.id,
        identity: "account",
        operation: "documents.get",
        input: { workspaceId: "one", documentId: "doc" },
      } as const;
      expect(await facade.invoke(input)).toMatchObject({ status: "ok" });
      await expect(facade.invoke(input)).rejects.toMatchObject({
        detail: { code: "rate_limited", retryable: true },
      });
      await expect(facade.invoke(input)).rejects.toMatchObject({
        detail: { code: "rate_limited", retryable: true },
      });
      now += 500;
      expect(await facade.invoke(input)).toMatchObject({ status: "ok" });
    } finally {
      h.close();
    }
  });

  it("requires idempotency for writes and never retries an uncertain result", async () => {
    const h = harness();
    try {
      const connection = await connect(h, "docs");
      const facade = h.broker.forApp("app-a");
      await expect(
        facade.invoke({
          connectionId: connection.id,
          identity: "account",
          operation: "documents.create",
          input: { workspaceId: "one", title: "missing id", body: "body" },
        }),
      ).rejects.toMatchObject({ detail: { code: "request_id_required" } });
      const request = {
        connectionId: connection.id,
        identity: "account",
        operation: "documents.create",
        requestId: "request-uncertain",
        input: { workspaceId: "one", title: "uncertain", body: "body" },
      } as const;
      expect(await facade.invoke(request)).toMatchObject({ status: "outcome_unknown" });
      expect(
        await facade.invoke({
          ...request,
          input: { body: "body", title: "uncertain", workspaceId: "one" },
        }),
      ).toMatchObject({ status: "outcome_unknown" });
      expect(h.invocations).toHaveLength(1);
      await expect(
        facade.invoke({ ...request, input: { ...request.input, body: "changed" } }),
      ).rejects.toMatchObject({ detail: { code: "request_id_conflict" } });
    } finally {
      h.close();
    }
  });

  it("hashes and invokes the persisted JSON form of input values", async () => {
    const jsonWrite: OperationDescriptor = {
      name: "payloads.create",
      description: "Create one flexible payload.",
      inputSchema: {
        type: "object",
        properties: { payload: {} },
        required: ["payload"],
        additionalProperties: false,
      },
      appAccess: {
        sideEffects: "write",
        approvalPreview: { summary: "Create a flexible payload." },
      },
    };
    const h = harness({ operations: [...operations, jsonWrite] });
    try {
      const connection = await connect(h, "docs");
      const facade = h.broker.forApp("app-a");
      const request = {
        connectionId: connection.id,
        identity: "account",
        operation: jsonWrite.name,
        requestId: "request-date-payload",
      } as const;

      await expect(
        facade.invoke({
          ...request,
          input: { payload: new Date("2026-10-26T00:00:00.000Z") },
        }),
      ).resolves.toMatchObject({ status: "ok" });
      expect(h.invocations[0]?.call.input).toEqual({
        payload: "2026-10-26T00:00:00.000Z",
      });
      await expect(
        facade.invoke({
          ...request,
          input: { payload: new Date("2026-10-27T00:00:00.000Z") },
        }),
      ).rejects.toMatchObject({ detail: { code: "request_id_conflict" } });
    } finally {
      h.close();
    }
  });

  it("recovers unstarted and uncertain crash-orphaned writes", async () => {
    const h = harness();
    try {
      const connection = await connect(h, "docs");
      const requestId = "request-running-write";
      const input = { workspaceId: "one", title: "Running", body: "private" };
      h.access.createOrGetInvocation({
        id: "running-write",
        appId: "app-a",
        connectionId: connection.id,
        identity: "account",
        operation: "documents.create",
        requestIdHash: createHash("sha256").update(requestId).digest("hex"),
        inputHash: createHash("sha256")
          .update(JSON.stringify({ body: "private", title: "Running", workspaceId: "one" }))
          .digest("hex"),
        input,
        sideEffects: "write",
        accessRevision: 0,
      });
      await h.access.transitionInvocation("running-write", ["ready"], "running");
      const readyRequestId = "request-ready-write";
      const readyInput = { workspaceId: "one", title: "Ready", body: "private" };
      h.access.createOrGetInvocation({
        id: "ready-write",
        appId: "app-a",
        connectionId: connection.id,
        identity: "account",
        operation: "documents.create",
        requestIdHash: createHash("sha256").update(readyRequestId).digest("hex"),
        inputHash: createHash("sha256")
          .update(JSON.stringify({ body: "private", title: "Ready", workspaceId: "one" }))
          .digest("hex"),
        input: readyInput,
        sideEffects: "write",
        accessRevision: 0,
      });
      for (const id of ["active-pending-write", "orphaned-pending-write"]) {
        h.access.createOrGetInvocation({
          id,
          appId: "app-a",
          connectionId: connection.id,
          identity: "account",
          operation: "documents.create",
          requestIdHash: createHash("sha256").update(id).digest("hex"),
          inputHash: createHash("sha256").update(`${id}-input`).digest("hex"),
          input: { workspaceId: "one", title: id, body: "private" },
          sideEffects: "write",
          accessRevision: 0,
        });
        await h.access.transitionInvocation(id, ["ready"], "pending_approval");
      }
      const request = {
        connectionId: connection.id,
        identity: "account",
        operation: "documents.create",
        requestId,
        input,
      } as const;

      await expect(h.broker.forApp("app-a").invoke(request)).rejects.toMatchObject({
        detail: { code: "request_in_progress", retryable: true },
      });
      expect(await h.access.recoverInterruptedInvocations(["active-pending-write"])).toBe(3);
      expect(await h.broker.forApp("app-a").invoke(request)).toEqual({
        status: "outcome_unknown",
        executionId: "running-write",
      });
      expect(
        await h.broker.forApp("app-a").invoke({
          ...request,
          requestId: readyRequestId,
          input: readyInput,
        }),
      ).toEqual({
        status: "duplicate",
        executionId: "ready-write",
        outcome: "failed",
        errorCode: "capability_unavailable",
      });
      expect(await h.access.getInvocation("running-write")).toMatchObject({
        status: "outcome_unknown",
        input: null,
      });
      expect(await h.access.getInvocation("ready-write")).toMatchObject({
        status: "failed",
        input: null,
      });
      expect(await h.access.getInvocation("active-pending-write")).toMatchObject({
        status: "pending_approval",
        input: expect.any(Object),
      });
      expect(await h.access.getInvocation("orphaned-pending-write")).toMatchObject({
        status: "failed",
        errorCode: "capability_unavailable",
        input: null,
      });
      const recoveryAudit = (await h.access.listAuditForApp("app-a")).map((entry) => ({
        approval: entry.approval,
        executionId: entry.executionId,
        requestIdHash: entry.requestIdHash,
        status: entry.status,
      }));
      expect(recoveryAudit).toHaveLength(3);
      expect(recoveryAudit).toEqual(
        expect.arrayContaining([
          {
            approval: "not_required",
            executionId: "running-write",
            requestIdHash: createHash("sha256").update(requestId).digest("hex"),
            status: "outcome_unknown",
          },
          {
            approval: "not_required",
            executionId: "ready-write",
            requestIdHash: createHash("sha256").update(readyRequestId).digest("hex"),
            status: "capability_unavailable",
          },
          {
            approval: "pending",
            executionId: "orphaned-pending-write",
            requestIdHash: createHash("sha256").update("orphaned-pending-write").digest("hex"),
            status: "capability_unavailable",
          },
        ]),
      );
    } finally {
      h.close();
    }
  });

  it("does not deduplicate read operations when a requestId is supplied", async () => {
    const h = harness();
    try {
      const connection = await connect(h, "docs");
      const request = {
        connectionId: connection.id,
        identity: "account",
        operation: "documents.get",
        requestId: "logical-task-id",
        input: { workspaceId: "one", documentId: "doc" },
      } as const;

      expect(await h.broker.forApp("app-a").invoke(request)).toMatchObject({
        status: "ok",
        data: { operation: "documents.get" },
      });
      expect(await h.broker.forApp("app-a").invoke(request)).toMatchObject({
        status: "ok",
        data: { operation: "documents.get" },
      });
      expect(h.invocations).toHaveLength(2);
    } finally {
      h.close();
    }
  });

  it("records a completed write as succeeded when its output cannot be returned", async () => {
    const h = harness();
    try {
      const connection = await connect(h, "docs");
      const request = {
        connectionId: connection.id,
        identity: "account",
        operation: "documents.create",
        requestId: "request-huge-output",
        input: { workspaceId: "one", title: "huge-output", body: "body" },
      } as const;
      const first = await h.broker.forApp("app-a").invoke(request);
      expect(first).toMatchObject({ status: "ok" });
      if (first.status !== "ok") throw new Error("expected success");
      expect(first).not.toHaveProperty("data");
      expect(await h.access.getInvocation(first.executionId)).toMatchObject({
        status: "succeeded",
        input: null,
      });
      expect(await h.broker.forApp("app-a").invoke(request)).toEqual({
        status: "duplicate",
        executionId: first.executionId,
        outcome: "succeeded",
      });
      expect(h.invocations).toHaveLength(1);

      expect(await h.access.pruneExpiredData(new Date(Date.now() + 1_000))).toMatchObject({
        invocations: 1,
      });
      expect(await h.access.getInvocation(first.executionId)).toBeNull();
    } finally {
      h.close();
    }
  });

  it("prunes completed read invocation rows without waiting for retention", async () => {
    const h = harness();
    try {
      const connection = await connect(h, "docs");
      const result = await h.broker.forApp("app-a").invoke({
        connectionId: connection.id,
        identity: "account",
        operation: "documents.get",
        input: { workspaceId: "one", documentId: "doc" },
      });
      if (result.status !== "ok") throw new Error("expected success");

      expect(await h.access.pruneExpiredData(new Date(0))).toMatchObject({ invocations: 1 });
      expect(await h.access.getInvocation(result.executionId)).toBeNull();
    } finally {
      h.close();
    }
  });

  it("finishes an invocation when the Action engine throws", async () => {
    const h = harness();
    try {
      const connection = await connect(h, "docs");
      rs.spyOn(h.engine, "run").mockRejectedValueOnce(new Error("approval storage unavailable"));
      await expect(
        h.broker.forApp("app-a").invoke({
          connectionId: connection.id,
          identity: "account",
          operation: "documents.get",
          input: { workspaceId: "one", documentId: "doc" },
        }),
      ).rejects.toMatchObject({ detail: { code: "provider_error", retryable: true } });
      const [stored] = await h.db.select().from(appConnectionInvocations);
      expect(stored).toMatchObject({
        status: "failed",
        input: null,
      });
    } finally {
      h.close();
    }
  });

  it("does not report an unclaimed write as having an unknown outcome", async () => {
    const h = harness();
    try {
      const connection = await connect(h, "docs");
      rs.spyOn(h.engine, "run").mockRejectedValueOnce(new Error("engine unavailable"));

      await expect(
        h.broker.forApp("app-a").invoke({
          connectionId: connection.id,
          identity: "account",
          operation: "documents.create",
          requestId: "request-engine-unavailable",
          input: { workspaceId: "one", title: "Not sent", body: "private" },
        }),
      ).rejects.toMatchObject({ detail: { code: "capability_unavailable", retryable: false } });
      expect(h.invocations).toHaveLength(0);
      const [stored] = await h.db.select().from(appConnectionInvocations);
      expect(stored).toMatchObject({
        status: "failed",
        errorCode: "capability_unavailable",
        input: null,
      });
    } finally {
      h.close();
    }
  });

  it("treats a non-ok engine result after a write claim as outcome unknown", async () => {
    const h = harness();
    try {
      const connection = await connect(h, "docs");
      rs.spyOn(h.engine, "run").mockImplementationOnce(async (_name, args) => {
        await h.access.updateInvocation(String(args.invocationId), "running");
        return { status: "error", error: "persistence failed after provider execution" };
      });

      const result = await h.broker.forApp("app-a").invoke({
        connectionId: connection.id,
        identity: "account",
        operation: "documents.create",
        requestId: "request-engine-error",
        input: { workspaceId: "one", title: "Maybe created", body: "body" },
      });

      expect(result).toMatchObject({ status: "outcome_unknown" });
      expect(await h.access.getInvocation(result.executionId)).toMatchObject({
        status: "outcome_unknown",
        errorCode: "outcome_unknown",
        input: null,
      });
    } finally {
      h.close();
    }
  });

  it("uses the same code-unit ordering across operation pages", async () => {
    const names = ["a_b", "a-b", "a.b", "ab", "aB"];
    const h = harness({
      operations: names.map((name) => ({
        name,
        description: name,
        inputSchema: { type: "object" },
        appAccess: { sideEffects: "read-only" },
      })),
    });
    try {
      const connection = await connect(h, "docs");
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await h.broker.forApp("app-a").operations({
          connectionId: connection.id,
          identity: "account",
          limit: 1,
          cursor,
        });
        seen.push(...page.operations.map((operation) => operation.name));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toEqual(["a-b", "a.b", "aB", "a_b", "ab"]);
    } finally {
      h.close();
    }
  });

  it("lists every connection, paginated deterministically", async () => {
    const h = harness();
    try {
      const first = await connect(h, "first");
      const second = await connect(h, "second", true);
      const third = await connect(h, "third", true);
      const facade = h.broker.forApp("app-a");
      const pageOne = await facade.list({ limit: 2 });
      expect(pageOne.connections).toHaveLength(2);
      const pageTwo = await facade.list({ limit: 2, cursor: pageOne.nextCursor });
      expect(pageTwo.connections).toHaveLength(1);
      expect(
        [...pageOne.connections, ...pageTwo.connections].map((entry) => entry.connectionId).sort(),
      ).toEqual([first.id, second.id, third.id].sort());
    } finally {
      h.close();
    }
  });
});

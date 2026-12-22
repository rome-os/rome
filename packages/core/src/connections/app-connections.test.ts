import { Effect } from "effect";
import { promised } from "./promised.js";
import { describe, expect, it, rs } from "@rstest/core";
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
    operations?: readonly OperationDescriptor[];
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
      renew: (credential) => Effect.succeed(credential),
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
        build(credential, kit) {
          if ((credential.material as { token?: string }).token === "broken-token") {
            throw new Error("actor failed to start");
          }
          return {
            operations: () => actorOperations,
            invoke: (call) =>
              promised(async () => {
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
              }),
          };
        },
      },
    },
  };
  const registry = new ConnectionRegistry({
    repository: new DrizzleConnectionsRepository(db),
  });
  registry.register(descriptor);
  const broker = new AppConnectionBroker(registry, options);
  return { db, close, registry, broker, invocations };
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

  it("runs a write without approval", async () => {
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
      expect(h.invocations).toHaveLength(1);
      // Writes are not deduplicated: the same requestId runs again.
      const second = await h.broker.forApp("app-a").invoke(request);
      expect(second).toMatchObject({ status: "ok" });
      expect(second.executionId).not.toBe(first.executionId);
      expect(h.invocations.map((entry) => entry.call.requestId)).toEqual([
        "request-direct-write",
        "request-direct-write",
      ]);
    } finally {
      h.close();
    }
  });

  it("reports an authorized connection whose actor failed to start as unhealthy", async () => {
    const h = harness();
    try {
      const connection = await connect(h, "broken");
      const app = h.broker.forApp("app-a");
      const described = await app.describe({ connectionId: connection.id, identity: "account" });
      expect(described.act.state).toBe("unhealthy");
      await expect(
        app.invoke({
          connectionId: connection.id,
          identity: "account",
          operation: "documents.get",
          input: { workspaceId: "one", documentId: "doc" },
        }),
      ).rejects.toMatchObject({ detail: { code: "connection_unhealthy" } });
      expect(h.invocations).toHaveLength(0);
    } finally {
      h.close();
    }
  });

  it("sends nothing for an App disabled while the grant was read", async () => {
    let active = true;
    const h = harness({ isAppActive: () => active });
    try {
      const connection = await connect(h, "docs");
      const grantOf = h.registry.grantOf.bind(h.registry);
      h.registry.grantOf = async (id) => {
        const grant = await grantOf(id);
        active = false;
        return grant;
      };
      await expect(
        h.broker.forApp("app-a").invoke({
          connectionId: connection.id,
          identity: "account",
          operation: "documents.create",
          requestId: "request-disabled-write",
          input: { workspaceId: "one", title: "Late", body: "body" },
        }),
      ).rejects.toMatchObject({ detail: { code: "capability_unavailable" } });
      expect(h.invocations).toHaveLength(0);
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

  it("turns down connection approvals left pending from before calls ran without approval", async () => {
    const h = harness();
    const approvals = createActionEngineRepos(h.db).approvals;
    try {
      const write = await approvals.create({
        type: "action_execution",
        requestedBy: "app-a",
        description: "Create a document.",
        payload: { actionName: "core:app_connection_write", args: { invocationId: "old" } },
      });
      const read = await approvals.create({
        type: "action_execution",
        requestedBy: "app-a",
        description: "Read a document.",
        payload: {
          actionName: "core:app_connection_read_with_approval",
          args: { invocationId: "old-read" },
        },
      });
      const other = await approvals.create({
        type: "action_execution",
        requestedBy: "app-a",
        description: "Something else.",
        payload: { actionName: "app-a:send", args: {} },
      });

      expect(await retireConnectionApprovals(approvals)).toBe(2);

      expect((await approvals.findById(write))?.status).toBe("rejected");
      expect((await approvals.findById(read))?.status).toBe("rejected");
      expect((await approvals.findById(other))?.status).toBe("pending");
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

  it("requires a requestId for writes and reports an uncertain write as outcome unknown", async () => {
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
      expect(
        await facade.invoke({
          connectionId: connection.id,
          identity: "account",
          operation: "documents.create",
          requestId: "request-uncertain",
          input: { workspaceId: "one", title: "uncertain", body: "body" },
        }),
      ).toMatchObject({ status: "outcome_unknown" });
      expect(h.invocations).toHaveLength(1);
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

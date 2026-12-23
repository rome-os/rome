import { describe, expect, it } from "@rstest/core";
import { Effect } from "effect";
import { NO_EVENTS } from "../test/no-events.js";
import { createTestDb } from "../test/db.js";
import { ConnectionRegistry } from "./registry.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import { AppConnectionBroker } from "./app-connections.js";
import { RomeConnections } from "./connection-layer/connections.js";
import { heldConnections } from "./held-connections.js";
import { feishu } from "./kinds/feishu/index.js";
import type { Endpoint } from "./kinds/feishu/transport.js";
const operation = "feishu.document.read";
function harness(answer?: (endpoint: Endpoint) => unknown) {
  const { db, close } = createTestDb();
  const calls: Array<{ bot: string; url: string }> = [];
  let gate: Promise<void> | undefined;
  let entered = () => {};
  let reply: unknown = { code: 0, data: { content: "SYNTHETIC_DOCUMENT_BODY" } };
  const { descriptor: full } = feishu({
    chatSettings: {} as never,
    pressed: async () => false,
    listAgents: () => [],
    requestAs:
      (_address, { appId }) =>
      (endpoint, leaving) =>
        Effect.promise(async () => {
          leaving();
          calls.push({ bot: appId, url: endpoint.url });
          if (answer) return answer(endpoint);
          entered();
          await gate;
          return reply;
        }),
  });
  if (!full) throw new Error("Expected Feishu descriptor");
  const registry = new ConnectionRegistry({
    repository: new DrizzleConnectionsRepository(db),
  });
  registry.register({ ...full, capabilities: {} });
  const connections = new RomeConnections({
    events: NO_EVENTS,
    held: heldConnections(registry),
    claimApproval: async () => false,
    offersCard: () => false,
  });
  const broker = new AppConnectionBroker(registry, { connections });
  const connect = async (bot: string, another = false) => {
    const connection = another
      ? await registry.connectAnother("feishu", bot)
      : await registry.connect("feishu", bot);
    await registry.giveGrant(
      "feishu",
      connection.id,
      "app",
      {
        material: { appId: bot, appSecret: "synthetic-only", domain: "feishu" },
        expiresAt: "never",
      },
      { appId: bot, domain: "feishu" },
    );
    return connection;
  };

  return {
    db,
    close,
    registry,
    broker,
    calls,
    connect,
    holdReads: () => {
      let release!: () => void;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      return { started, release };
    },
    setReply: (value: unknown) => {
      reply = value;
    },
  };
}
describe("Feishu document access through the App gateway", () => {
  it("lets every App read a document through any bot, with no grant", async () => {
    const h = harness();
    try {
      const bot = await h.connect("cli_botA");
      const input = {
        connectionId: bot.id,
        identity: "app",
        operation,
        input: { documentId: "DocumentA" },
      };
      expect((await h.broker.forApp("app-a").list()).connections).toEqual([
        expect.objectContaining({ connectionId: bot.id, identity: "app" }),
      ]);
      for (const appId of ["app-a", "app-b"]) {
        expect(await h.broker.forApp(appId).invoke(input)).toMatchObject({
          status: "ok",
          data: { content: "SYNTHETIC_DOCUMENT_BODY" },
        });
      }
      expect(h.calls).toHaveLength(2);
    } finally {
      await h.registry.stopAll();
      h.close();
    }
  });

  it("keeps provider permission failures distinct and does not include raw provider output", async () => {
    const h = harness();
    try {
      const bot = await h.connect("cli_botA");
      h.setReply({ code: 99991672, msg: "SYNTHETIC_PRIVATE_MESSAGE" });
      await expect(
        h.broker.forApp("app-a").invoke({
          connectionId: bot.id,
          identity: "app",
          operation,
          input: { documentId: "DocumentA" },
        }),
      ).rejects.toMatchObject({
        detail: {
          code: "provider_error",
          reason: "provider_scope_required",
          message: "The connection provider rejected the operation.",
          retryable: false,
        },
      });
    } finally {
      await h.registry.stopAll();
      h.close();
    }
  });
});

it("runs a Feishu write without approval", async () => {
  const providerCalls: string[] = [];
  const h = harness(({ url }) => {
    providerCalls.push(url);
    return { code: 0, data: { document_revision_id: 3 } };
  });
  try {
    const connection = await h.connect("cli_writer");
    const request = {
      connectionId: connection.id,
      identity: "app",
      operation: "feishu.document.update",
      requestId: "unique-request",
      input: { documentId: "Doc1", mode: "append", content: "private paragraphs" },
    };
    const app = h.broker.forApp("notes");
    expect(await app.invoke(request)).toMatchObject({ status: "ok" });
    expect(providerCalls).toEqual(["/open-apis/docx/v1/documents/Doc1/blocks/Doc1/children"]);
  } finally {
    await h.registry.stopAll();
    h.close();
  }
});

it("a sign-in refused after a write's first step is an unknown outcome, and the next call breaks the connection", async () => {
  const refused = { code: 99991663 };
  const answers: unknown[] = [{ code: 0, data: { document_revision_id: 3 } }, refused, refused];
  const h = harness(() => answers.shift());
  try {
    const connection = await h.connect("cli_writer");
    const content = Array(51).fill("x").join("\n");
    const written = await h.broker.forApp("notes").invoke({
      connectionId: connection.id,
      identity: "app",
      operation: "feishu.document.update",
      requestId: "unique-request",
      input: { documentId: "Doc1", mode: "append", content },
    });
    expect(written).toMatchObject({ status: "outcome_unknown" });
    const read = { operation, input: { documentId: "Doc1" }, identity: "app" };
    await expect(
      h.broker.forApp("notes").invoke({ ...read, connectionId: connection.id }),
    ).rejects.toBeDefined();
    await expect.poll(() => connection.state()).toBe("broken");
  } finally {
    await h.registry.stopAll();
    h.close();
  }
});

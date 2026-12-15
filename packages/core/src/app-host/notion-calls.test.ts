import { afterEach, expect, it, rs } from "@rstest/core";
import { AsyncResource } from "node:async_hooks";
import { ActionRegistryImpl } from "../apps/actions/registry.js";
import { IpcRpc, type IpcMessage, type IpcTransport } from "../apps/actions/ipc.js";
import { WorkerRpcServer, type WorkerRpcServices } from "../apps/actions/worker-rpc.js";
import type { ActionResult } from "../apps/actions/types.js";
import { callAction } from "../apps/actions/call-action.js";
import {
  NOTION_CALL_ACTION,
  NOTION_WRITE_ACTION,
  registerNotionActions,
} from "../connections/notion/actions.js";
import type { ConnectionRegistry } from "../connections/registry.js";
import { createTestRome, type TestRome } from "../test/kit/index.js";
import { notionWorkerCalls, registerNotionActionProxies } from "./notion-calls.js";

let rome: TestRome;
const cleanup: (() => void)[] = [];
afterEach(async () => {
  cleanup.splice(0).forEach((close) => close());
  await rome?.cleanup();
});

function peers(server: WorkerRpcServer) {
  const mainInbox = new Set<(message: IpcMessage) => void>();
  const workerInbox = new Set<(message: IpcMessage) => void>();
  const mainContext = new AsyncResource("notion-main");
  const endpoint = (
    inbox: typeof mainInbox,
    outbox: typeof mainInbox,
    main: boolean,
  ): IpcTransport => ({
    connected: true,
    send(message) {
      const copy = structuredClone(message);
      queueMicrotask(() => {
        const deliver = () => {
          for (const listener of outbox) listener(copy);
        };
        if (main) mainContext.runInAsyncScope(deliver);
        else deliver();
      });
    },
    onMessage(listener) {
      inbox.add(listener);
      return () => {
        inbox.delete(listener);
      };
    },
    onDisconnect: () => () => {},
  });
  const main = new IpcRpc(endpoint(mainInbox, workerInbox, false), "main");
  const worker = new IpcRpc(endpoint(workerInbox, mainInbox, true), "worker");
  server.register(main);
  cleanup.push(() => {
    main.dispose();
    worker.dispose();
    mainContext.emitDestroy();
  });
  return worker;
}

async function setup() {
  const invoke = rs.fn().mockResolvedValue({ status: 200, data: { object: "page" }, headers: {} });
  let connected = true;
  const mainActions = new ActionRegistryImpl();
  registerNotionActions(
    mainActions,
    {
      find: () => (connected ? [{ id: "notion-1", state: () => "working", act: { invoke } }] : []),
    } as unknown as ConnectionRegistry,
    {
      claimApprovedSend: (id, argsHash) =>
        rome.repos.approvals.claimApprovedEffect(id, NOTION_WRITE_ACTION, argsHash),
    },
  );
  const worker = peers(
    new WorkerRpcServer({} as WorkerRpcServices, notionWorkerCalls(mainActions)),
  );
  rome = await createTestRome();
  registerNotionActionProxies(rome.actionRegistry, (method, params) =>
    worker.call<unknown, ActionResult>(method, params),
  );
  return {
    invoke,
    worker,
    setConnected: (value: boolean) => {
      connected = value;
    },
  };
}

const PAGE_ID = "0123456789abcdef0123456789abcdef";

it("reads and edits across the real IPC boundary, and trashes only once per approval", async () => {
  const { invoke, worker, setConnected } = await setup();
  expect(rome.actionRegistry.get(NOTION_WRITE_ACTION)!.config.requiresApproval).toBe(true);
  const read = { path: `/v1/pages/${PAGE_ID}`, method: "GET" };
  expect(await rome.actionEngine.run(NOTION_CALL_ACTION, read)).toMatchObject({
    status: "ok",
    data: { connectionId: "notion-1" },
  });
  // An ordinary edit needs no approval.
  const edit = { path: `/v1/blocks/${PAGE_ID}/children`, method: "PATCH", body: { children: [] } };
  expect(await rome.actionEngine.run(NOTION_CALL_ACTION, edit)).toMatchObject({ status: "ok" });
  setConnected(false);
  expect(await rome.actionEngine.run(NOTION_CALL_ACTION, read)).toMatchObject({
    status: "error",
    error: expect.stringContaining("notion_not_connected:"),
  });
  setConnected(true);
  invoke.mockClear();

  const trash = {
    operation: "trash",
    connectionId: "notion-1",
    blockId: PAGE_ID,
    text: "Old plan",
  };
  rome.actionRegistry.register({
    config: {
      name: "test:workflow",
      type: "custom",
      description: "test",
      complexity: "simple",
      speed: "fast",
      reliability: "high",
      sideEffects: "write",
    },
    execute: () => callAction(NOTION_WRITE_ACTION, trash),
  });
  const pending = await rome.actionEngine.run("test:workflow", {}, { initiator: "routine:test" });
  expect(pending.status).toBe("pending_approval");
  expect(invoke).not.toHaveBeenCalled();
  if (pending.status !== "pending_approval") throw new Error("Expected approval");
  await rome.repos.approvals.resolvePending(pending.approval.approvalId, "approve", "guardian");
  await rome.approvalHandler.onApproved(pending.approval.approvalId);
  await rome.approvalHandler.onApproved(pending.approval.approvalId);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith({ operation: "write", input: trash });

  // A bare worker RPC is not a native action body, and cannot change Notion.
  expect(
    await worker.call("notion.execute", { name: NOTION_WRITE_ACTION, args: trash }),
  ).toMatchObject({ status: "error" });
  expect(invoke).toHaveBeenCalledTimes(1);
});

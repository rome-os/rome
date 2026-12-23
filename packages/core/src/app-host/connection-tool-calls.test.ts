import { actionExecutionContext } from "../apps/actions/context.js";
import { afterEach, expect, it, rs } from "@rstest/core";
import { withForwardedApprovalId } from "../connections/approved-send.js";
import type { ActionSubprocessRunner } from "../apps/actions/action-subprocess.js";
import type { ActionWorkerPayload } from "../apps/actions/worker-protocol.js";
import { AsyncResource } from "node:async_hooks";
import { ActionRegistryImpl } from "../apps/actions/registry.js";
import {
  IpcRpc,
  IpcRpcTimeoutError,
  type IpcMessage,
  type IpcTransport,
} from "../apps/actions/ipc.js";
import { WorkerRpcServer, type WorkerRpcServices } from "../apps/actions/worker-rpc.js";
import type { ActionResult } from "../apps/actions/types.js";
import { callAction } from "../apps/actions/call-action.js";
import {
  GMAIL_DOWNLOAD_ACTION,
  GMAIL_READ_ACTION,
  GMAIL_SEND_ACTION,
  GMAIL_TOOLS,
} from "../connections/gmail/actions.js";
import {
  OUTLOOK_READ_ACTION,
  OUTLOOK_SEND_ACTION,
  OUTLOOK_TOOLS,
} from "../connections/outlook/actions.js";
import {
  NOTION_CALL_ACTION,
  NOTION_TOOLS,
  NOTION_WRITE_ACTION,
} from "../connections/notion/actions.js";
import type { ConnectionRegistry } from "../connections/registry.js";
import { signedInAccounts } from "../connections/signed-in-accounts.js";
import { createTestRome, type TestRome } from "../test/kit/index.js";
import {
  ACCOUNT_TOOL_ACTION,
  Connectors,
  registerAccountToolCall,
} from "../connections/connectors/connectors.js";
import { toolData } from "../connections/built-in-tool.js";
import {
  connectionToolWorkerCalls,
  findConnectorTool,
  registerConnectionToolProxies,
} from "./connection-tool-calls.js";
import { registerConnectionTools } from "../connections/tool.js";

let rome: TestRome;
const cleanup: (() => void)[] = [];
afterEach(async () => {
  cleanup.splice(0).forEach((close) => close());
  await rome?.cleanup();
});

function peers(server: WorkerRpcServer) {
  const mainInbox = new Set<(message: IpcMessage) => void>();
  const workerInbox = new Set<(message: IpcMessage) => void>();
  const mainContext = new AsyncResource("tools-main");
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
  const invoke = rs.fn().mockResolvedValue({ status: 200, data: { id: "message-1" }, headers: {} });
  let connected = true;
  const mainActions = new ActionRegistryImpl();
  registerConnectionTools(
    mainActions,
    GMAIL_TOOLS,
    {
      find: () => (connected ? [{ id: "google-1", state: () => "working", act: { invoke } }] : []),
      grantOf: async () => ({
        profile: {
          scopes: [
            "https://www.googleapis.com/auth/gmail.readonly",
            "https://www.googleapis.com/auth/gmail.send",
          ],
        },
      }),
    } as unknown as ConnectionRegistry,
    {
      claimApproval: (id, action, argsHash) =>
        rome.repos.approvals.claimApprovedEffect(id, action, argsHash),
    },
  );
  registerConnectionTools(
    mainActions,
    OUTLOOK_TOOLS,
    {
      find: () =>
        connected ? [{ id: "microsoft-1", state: () => "working", act: { invoke } }] : [],
      grantOf: async () => ({ profile: { scopes: ["User.Read", "Mail.Read", "Mail.Send"] } }),
    } as unknown as ConnectionRegistry,
    {
      claimApproval: (id, action, argsHash) =>
        rome.repos.approvals.claimApprovedEffect(id, action, argsHash),
    },
  );
  registerConnectionTools(
    mainActions,
    NOTION_TOOLS,
    {
      find: () => (connected ? [{ id: "notion-1", state: () => "working", act: { invoke } }] : []),
    } as unknown as ConnectionRegistry,
    {
      claimApproval: (id, action, argsHash) =>
        rome.repos.approvals.claimApprovedEffect(id, action, argsHash),
    },
  );
  const worker = peers(
    new WorkerRpcServer({} as WorkerRpcServices, connectionToolWorkerCalls(mainActions)),
  );
  rome = await createTestRome();
  registerConnectionToolProxies(rome.actionRegistry, (method, params) =>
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

it("uses worker registrations and the real IPC boundary for Gmail reads and approved nested sends", async () => {
  const { invoke, worker, setConnected } = await setup();
  expect(rome.actionRegistry.get(GMAIL_SEND_ACTION)!.config.requiresApproval).toBe(true);
  const read = { path: "/gmail/v1/users/me/profile" };
  expect(await rome.actionEngine.run(GMAIL_READ_ACTION, read)).toMatchObject({
    status: "ok",
    data: { connectionId: "google-1" },
  });
  const part = { connectionId: "google-1", messageId: "m1", partId: "1" };
  expect(await rome.actionEngine.run(GMAIL_DOWNLOAD_ACTION, part)).toMatchObject({ status: "ok" });
  expect(invoke).toHaveBeenCalledWith({ operation: "download", input: part });
  setConnected(false);
  expect(await rome.actionEngine.run(GMAIL_READ_ACTION, read)).toMatchObject({
    status: "error",
    error: expect.stringContaining("gmail_not_connected:"),
  });
  setConnected(true);
  invoke.mockClear();
  const message = {
    connectionId: "google-1",
    from: "guardian@example.com",
    to: ["friend@example.com"],
    subject: "Approved subject",
    body: "Approved body",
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
    execute: () => callAction(GMAIL_SEND_ACTION, message),
  });
  const pending = await rome.actionEngine.run("test:workflow", {}, { initiator: "routine:test" });
  expect(pending.status).toBe("pending_approval");
  expect(invoke).not.toHaveBeenCalled();
  if (pending.status !== "pending_approval") throw new Error("Expected approval");
  await rome.repos.approvals.resolvePending(pending.approval.approvalId, "approve", "guardian");
  await rome.approvalHandler.onApproved(pending.approval.approvalId);
  await rome.approvalHandler.onApproved(pending.approval.approvalId);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith({ operation: "send", input: message });

  // A bare worker RPC is not a native action body, and cannot send mail.
  expect(
    await worker.call("connectionTool.execute", { name: GMAIL_SEND_ACTION, args: message }),
  ).toMatchObject({ status: "error" });
  expect(invoke).toHaveBeenCalledTimes(1);
});

const approvedMessage = {
  connectionId: "google-1",
  from: "guardian@example.com",
  to: ["friend@example.com"],
  subject: "Approved",
  body: "Exact approved body",
};
const workflowConfig = {
  name: "test:several_sends",
  type: "custom" as const,
  description: "test",
  complexity: "simple" as const,
  speed: "fast" as const,
  reliability: "high" as const,
  sideEffects: "write" as const,
};

it("approving only B never sends rejected A from the same replay snapshot", async () => {
  const { invoke } = await setup();
  const first = { ...approvedMessage, subject: "Rejected A", to: ["unapproved@example.com"] };
  const second = { ...approvedMessage, subject: "Approved B" };
  rome.actionRegistry.register({
    config: workflowConfig,
    execute: async () => {
      await callAction(GMAIL_SEND_ACTION, first);
      return callAction(GMAIL_SEND_ACTION, second);
    },
  });
  expect(await rome.actionEngine.run(workflowConfig.name, {})).toMatchObject({
    status: "pending_approval",
  });
  const pending = await rome.repos.approvals.list("pending");
  const a = pending.find(
    (row) => (row.payload as { args: typeof first }).args.subject === first.subject,
  )!;
  const b = pending.find(
    (row) => (row.payload as { args: typeof second }).args.subject === second.subject,
  )!;
  await rome.repos.approvals.resolvePending(a.id, "reject", "guardian");
  await rome.repos.approvals.resolvePending(b.id, "approve", "guardian");
  await rome.approvalHandler.onApproved(b.id);
  // B's card authorizes B's exact effect independently. The rejected A entry
  // is refused, never sent, and does not consume or duplicate B's approval.
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith({ operation: "send", input: second });
  expect(
    (await rome.repos.approvals.list("pending")).find(
      (row) => (row.payload as { args: typeof second }).args.subject === second.subject,
    ),
  ).toBeUndefined();
});

it("one approval sends once when two identical nested calls replay concurrently", async () => {
  const { invoke } = await setup();
  rome.actionRegistry.register({
    config: workflowConfig,
    execute: async () => ({
      status: "ok",
      data: await Promise.all([
        callAction(GMAIL_SEND_ACTION, approvedMessage),
        callAction(GMAIL_SEND_ACTION, approvedMessage),
      ]),
    }),
  });
  expect(await rome.actionEngine.run(workflowConfig.name, {})).toMatchObject({
    status: "pending_approval",
  });
  const pending = await rome.repos.approvals.list("pending");
  expect(pending).toHaveLength(2);
  await rome.repos.approvals.resolvePending(pending[0].id, "approve", "guardian");
  await rome.approvalHandler.onApproved(pending[0].id);
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("forging the native IPC caller does not replace an exact, resolved, unused main-side approval", async () => {
  const { invoke, worker } = await setup();
  const id = await rome.repos.approvals.create({
    type: "action_execution",
    requestedBy: "test",
    description: "fake approval",
    payload: { actionName: GMAIL_SEND_ACTION, args: approvedMessage },
  });
  const forged = (approvalId: string, args: Record<string, unknown>) =>
    actionExecutionContext.run(
      {
        actionName: GMAIL_SEND_ACTION,
        executionId: "forged",
        rootExecutionId: "forged",
        initiator: `approval:${approvalId}`,
      },
      () => worker.call("connectionTool.execute", { name: GMAIL_SEND_ACTION, args, approvalId }),
    );
  expect(await forged("missing", approvedMessage)).toMatchObject({ status: "error" });
  expect(await forged(id, approvedMessage)).toMatchObject({ status: "error" });
  await rome.repos.approvals.resolvePending(id, "approve", "guardian");
  expect(await forged(id, approvedMessage)).toMatchObject({ status: "error" });
  await rome.repos.approvals.claimExecution(id);
  for (const extra of [
    { cc: ["added@example.org"] },
    { bcc: ["added@example.org"] },
    { attachments: [{ path: "/projects/a", filename: "a", size: 1, sha256: "0".repeat(64) }] },
  ]) {
    expect(await forged(id, { ...approvedMessage, ...extra })).toMatchObject({ status: "error" });
  }
  expect(await forged(id, { ...approvedMessage, body: "Unapproved replacement" })).toMatchObject({
    status: "error",
  });
  expect(invoke).not.toHaveBeenCalled();
  expect(await forged(id, approvedMessage)).toMatchObject({ status: "ok" });
  expect(await forged(id, approvedMessage)).toMatchObject({ status: "error" });
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("carries Outlook reads and approved sends over the same IPC boundary", async () => {
  const { invoke, worker } = await setup();
  expect(rome.actionRegistry.get(OUTLOOK_SEND_ACTION)!.config.requiresApproval).toBe(true);
  expect(await rome.actionEngine.run(OUTLOOK_READ_ACTION, { path: "/v1.0/me" })).toMatchObject({
    status: "ok",
    data: { connectionId: "microsoft-1" },
  });
  invoke.mockClear();
  const message = { ...approvedMessage, connectionId: "microsoft-1" };
  rome.actionRegistry.register({
    config: workflowConfig,
    execute: () => callAction(OUTLOOK_SEND_ACTION, message),
  });
  const pending = await rome.actionEngine.run(
    workflowConfig.name,
    {},
    { initiator: "routine:test" },
  );
  if (pending.status !== "pending_approval") throw new Error("Expected approval");
  expect(invoke).not.toHaveBeenCalled();
  await rome.repos.approvals.resolvePending(pending.approval.approvalId, "approve", "guardian");
  await rome.approvalHandler.onApproved(pending.approval.approvalId);
  await rome.approvalHandler.onApproved(pending.approval.approvalId);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith({ operation: "send", input: message });
  expect(
    await worker.call("connectionTool.execute", { name: OUTLOOK_SEND_ACTION, args: message }),
  ).toMatchObject({ status: "error" });
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("allows the profile read and upload to finish before the Gmail worker times out", async () => {
  const actions = new ActionRegistryImpl();
  const call = rs.fn().mockResolvedValue({ status: "ok" });
  registerConnectionToolProxies(actions, call);
  const send = actions.get(GMAIL_SEND_ACTION)!;
  await send.execute(approvedMessage);
  await send.execute({ ...approvedMessage, attachments: [{ filename: "a.pdf" }] });
  expect(call.mock.calls.map(([, , options]) => options.timeoutMs)).toEqual([65_000, 195_000]);
});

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
    await worker.call("connectionTool.execute", { name: NOTION_WRITE_ACTION, args: trash }),
  ).toMatchObject({ status: "error" });
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("answers a lost reply instead of throwing, which a routine would run again", async () => {
  const actions = new ActionRegistryImpl();
  registerConnectionToolProxies(actions, async (method) => {
    throw new IpcRpcTimeoutError(method, 65_000);
  });
  expect(
    await actions
      .get("system:call_account_tool")!
      .execute({ service: "shopify", tool: "call", args: {} }),
  ).toMatchObject({
    status: "error",
    error: expect.stringContaining("outcome is unknown"),
  });
});

it("a worker reaches an account's tool while the account is connected, by its name or its service", async () => {
  const callTool = rs.fn().mockResolvedValue(toolData({ status: 200 }));
  let connected = true;
  const account = { connectionId: "shopify-1", profile: { login: "acme.myshopify.com" } };
  const store = { id: "shopify-1", connectionKind: "shopify", account, act: { callTool } };
  const mainActions = new ActionRegistryImpl();
  const tool = { name: "call", description: "Call the store.", inputSchema: { type: "object" } };
  const send = {
    ...tool,
    name: "send",
    rome: {
      approval: { card: () => ({ title: "Send", summary: "One" }), untouched: "Nothing was sent." },
    },
  };
  let claim = async () => true;
  const connectors = new Connectors({
    accounts: signedInAccounts({
      all: () => (connected ? [{ ...store, state: () => "working" }] : []),
      registeredKinds: () => ["shopify"],
      getDescriptor: () => ({
        label: "Shopify",
        connectionKind: "shopify",
        service: { tools: () => [tool, send] },
      }),
    } as unknown as ConnectionRegistry),
    names: {
      all: () => new Map([["shopify-1", "shopify"]]),
      platformOf: (prefix) => (prefix === "shopify" ? "shopify" : undefined),
    },
    claimApproval: () => claim(),
    offersCard: () => true,
  });
  registerAccountToolCall(mainActions, (input) => connectors.callOf(input));
  mainActions.provide(connectors);
  const worker = peers(
    new WorkerRpcServer(
      {} as WorkerRpcServices,
      connectionToolWorkerCalls(mainActions, connectors),
    ),
  );
  const call = (method: string, params: unknown) => worker.call<unknown, unknown>(method, params);
  const detached: string[] = [];
  const dispatch = async ({ actionName, context }: ActionWorkerPayload) => {
    detached.push(actionName);
    return { executionId: context.executionId! };
  };
  rome = await createTestRome({
    engine: {
      findAction: (name) => findConnectorTool(name, call),
      processRole: "worker",
      actionSubprocessRunner: { dispatch } as unknown as ActionSubprocessRunner,
    },
  });
  registerConnectionToolProxies(rome.actionRegistry, call);

  const args = { path: "/x" };
  const byService = { service: "shopify", tool: "call", args };
  const done = { status: "ok", data: { status: 200 } };
  expect(await rome.actionEngine.run("shopify:call", args)).toMatchObject(done);
  expect(await rome.actionEngine.run(ACCOUNT_TOOL_ACTION, byService)).toMatchObject(done);
  expect(callTool).toHaveBeenCalledTimes(2);
  expect(callTool).toHaveBeenCalledWith("call", args, undefined);

  const sendApproved = async (id?: string) => {
    const action = (await findConnectorTool("shopify:send", call))!;
    expect(action.config.requiresApproval).toBe(true);
    expect(await action.preview!(args)).toMatchObject({ title: "Send" });
    return withForwardedApprovalId(id, () =>
      actionExecutionContext.run({ actionName: "shopify:send" } as never, () =>
        action.execute(args, {} as never),
      ),
    );
  };
  const untouched = { status: "error", error: expect.stringContaining("Nothing was sent.") };
  expect(await sendApproved()).toMatchObject(untouched);
  expect(await sendApproved("approval-1")).toMatchObject(done);
  claim = async () => false;
  expect(await sendApproved("approval-1")).toMatchObject(untouched);
  claim = async () => {
    throw new Error("SQLITE_BUSY");
  };
  expect(await sendApproved("approval-1")).toMatchObject(untouched);
  expect(callTool).toHaveBeenCalledTimes(3);

  // Main runs a detached call.
  await rome.actionEngine.dispatch("shopify:call", args);
  expect(detached).toEqual(["shopify:call"]);

  connected = false;
  expect(await rome.actionEngine.run("shopify:call", args)).toMatchObject({
    status: "error",
    error: expect.stringContaining("shopify_not_connected"),
  });
  expect(await rome.actionEngine.run(ACCOUNT_TOOL_ACTION, byService)).toMatchObject({
    status: "error",
    error: expect.stringContaining("shopify_not_connected"),
  });
});

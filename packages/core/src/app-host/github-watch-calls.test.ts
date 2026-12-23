import { afterEach, expect, it } from "@rstest/core";
import { AsyncResource } from "node:async_hooks";
import { ActionRegistryImpl } from "../apps/actions/registry.js";
import { IpcRpc, type IpcMessage, type IpcTransport } from "../apps/actions/ipc.js";
import { WorkerRpcServer, type WorkerRpcServices } from "../apps/actions/worker-rpc.js";
import type { ActionResult } from "../apps/actions/types.js";
import {
  GITHUB_SUBSCRIBE_ACTION,
  registerGithubWatchActions,
} from "../connections/github/watch-actions.js";
import { createTestRome, type TestRome } from "../test/kit/index.js";
import { githubWatchWorkerCalls, registerGithubWatchActionProxies } from "./github-watch-calls.js";

let rome: TestRome;
const cleanup: (() => void)[] = [];
afterEach(async () => {
  cleanup.splice(0).forEach((close) => close());
  await rome?.cleanup();
});

function peers(server: WorkerRpcServer) {
  const mainInbox = new Set<(message: IpcMessage) => void>();
  const workerInbox = new Set<(message: IpcMessage) => void>();
  const mainContext = new AsyncResource("github-watch-main");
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

it("runs a worker's subscribe in main, where the GitHub connection is", async () => {
  const subscribed: unknown[] = [];
  const mainActions = new ActionRegistryImpl();
  registerGithubWatchActions(mainActions, {
    async subscribe(target, events) {
      subscribed.push([target, events]);
      return { status: "ok", data: { hookId: 7 } };
    },
    unsubscribe: async () => ({ status: "ok" }),
  });
  const worker = peers(
    new WorkerRpcServer({} as WorkerRpcServices, githubWatchWorkerCalls(mainActions)),
  );
  // A worker, where the Connector's actions run.
  rome = await createTestRome();
  registerGithubWatchActionProxies(rome.actionRegistry, (method, params) =>
    worker.call<unknown, ActionResult>(method, params),
  );
  const run = (args: Record<string, unknown>) =>
    rome.actionEngine.run(GITHUB_SUBSCRIBE_ACTION, args);

  expect(await run({ repo: "acme/widgets", events: ["push"] })).toEqual({
    status: "ok",
    data: { hookId: 7 },
  });
  expect(subscribed).toEqual([[{ repo: "acme/widgets" }, ["push"]]]);
  expect(await run({ repo: "acme/widgets", org: "acme", events: ["push"] })).toMatchObject({
    status: "error",
    error: "Pass exactly one of `repo` or `org`.",
  });
  expect(subscribed).toHaveLength(1);
});

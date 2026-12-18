import { afterEach, expect, it } from "@rstest/core";
import { AsyncResource } from "node:async_hooks";
import { ActionRegistryImpl } from "../apps/actions/registry.js";
import { IpcRpc, type IpcMessage, type IpcTransport } from "../apps/actions/ipc.js";
import { WorkerRpcServer, type WorkerRpcServices } from "../apps/actions/worker-rpc.js";
import type { ActionResult } from "../apps/actions/types.js";
import {
  GITHUB_APP_WATCH_ACTION,
  registerGithubAppActions,
} from "../connections/github-app/actions.js";
import { createTestRome, type TestRome } from "../test/kit/index.js";
import { githubAppWorkerCalls, registerGithubAppActionProxies } from "./github-app-calls.js";

let rome: TestRome;
const cleanup: (() => void)[] = [];
afterEach(async () => {
  cleanup.splice(0).forEach((close) => close());
  await rome?.cleanup();
});

function peers(server: WorkerRpcServer) {
  const mainInbox = new Set<(message: IpcMessage) => void>();
  const workerInbox = new Set<(message: IpcMessage) => void>();
  const mainContext = new AsyncResource("github-app-main");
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

it("runs core:github_app_watch from a worker in main, where the GitHub connection is", async () => {
  // Main: no GitHub connection by repository.
  const mainActions = new ActionRegistryImpl();
  registerGithubAppActions(
    mainActions,
    { find: () => [] },
    {
      gatewayUrl: "https://github.gateway.test",
      endpoint: async () => null,
      secret: () => "unused",
      claimMailbox: () => () => {},
      watches: {
        keys: () => [],
        resolve: () => undefined,
        get: () => undefined,
        put: () => {},
        remove: () => {},
      },
    },
  );
  const worker = peers(
    new WorkerRpcServer({} as WorkerRpcServices, githubAppWorkerCalls(mainActions)),
  );
  // A worker, where the connector's actions run.
  rome = await createTestRome();
  registerGithubAppActionProxies(rome.actionRegistry, (method, params) =>
    worker.call<unknown, ActionResult>(method, params),
  );

  expect(
    await rome.actionEngine.run(GITHUB_APP_WATCH_ACTION, { repo: "acme/widgets", dryRun: true }),
  ).toMatchObject({
    status: "error",
    error: expect.stringContaining("github_app_not_connected:"),
  });
});

// Runs the Feishu connection for tests that hold its adapter or its tools directly.

import { Effect, Exit, Scope } from "effect";
import { settled } from "../../actor/messaging-client.js";
import type { FeishuAppMaterial } from "./descriptor.js";
import type { FeishuAdapter } from "./feishu.js";
import { feishuRuntime } from "./run.js";
import { feishuServiceAdapter } from "./service-adapter.js";
import { addressOf, type FeishuRequest } from "./transport.js";
import { heldAccount } from "../../test-fixtures.js";

/** An open Feishu account. `ask` stands in for Feishu, or the SDK runs for real.
 *  Every request `ask` gets has left Rome. */
export function openFeishu(
  material: FeishuAppMaterial,
  ask?: (endpoint: Parameters<FeishuRequest>[0]) => ReturnType<FeishuRequest>,
) {
  const adapter = feishuServiceAdapter(
    {
      requestAccess: () => Effect.never,
      renewAccess: ({ credential }) => Effect.succeed(credential),
    },
    ask &&
      (() => (endpoint, leaving) =>
        Effect.suspend(() => {
          leaving();
          return ask(endpoint);
        })),
  );
  const client = adapter.createClient(
    heldAccount({
      material: { ...material },
      expiresAt: "never",
    }),
  );
  const callTool = (name: string, args: Record<string, unknown>) =>
    settled(client.callTool(name, args));
  return {
    tools: adapter.tools("c1"),
    callTool,
    /** The tool's data. A failed result is thrown, with the reason an app gets. */
    async invoke(name: string, args: Record<string, unknown>): Promise<unknown> {
      const { isError, structuredContent, content } = await callTool(name, args);
      if (!isError) return structuredContent;
      throw Object.assign(
        new Error(content.map((block) => String(block.text)).join()),
        structuredContent,
      );
    },
    close: () => settled(client.close),
  };
}

/** Opens `adapter`'s long connection. Resolves once it is up, with what stops it. */
export async function startFeishu(adapter: FeishuAdapter): Promise<() => Promise<void>> {
  const scope = Scope.makeUnsafe();
  await feishuRuntime.runPromise(adapter.open.pipe(Scope.provide(scope)));
  return () => feishuRuntime.runPromise(Scope.close(scope, Exit.void));
}

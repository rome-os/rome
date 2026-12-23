// Runs the Feishu connection for tests that hold its adapter or its tools directly.

import { Effect, Exit, Scope } from "effect";
import { settled } from "../../actor/talker.js";
import type { FeishuAppMaterial } from "./descriptor.js";
import type { FeishuAdapter } from "./feishu.js";
import { feishuRuntime } from "./run.js";
import { feishuService } from "./service.js";
import { addressOf, type FeishuRequest } from "./transport.js";

/** An open Feishu account. `ask` stands in for Feishu, or the SDK runs for real.
 *  Every request `ask` gets has left Rome. */
export function openFeishu(
  material: FeishuAppMaterial,
  ask?: (endpoint: Parameters<FeishuRequest>[0]) => ReturnType<FeishuRequest>,
) {
  const service = feishuService(
    { connect: () => Effect.never, renew: ({ credential }) => Effect.succeed(credential) },
    ask &&
      (() => (endpoint, leaving) =>
        Effect.suspend(() => {
          leaving();
          return ask(endpoint);
        })),
  );
  const session = service.open({
    address: addressOf(material.domain),
    credential: { material: { ...material }, expiresAt: "never" },
  });
  const callTool = (name: string, args: Record<string, unknown>) =>
    settled(session.callTool(name, args));
  return {
    tools: service.tools(),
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
    close: () => settled(session.close),
  };
}

/** Opens `adapter`'s long connection. Resolves once it is up, with what stops it. */
export async function startFeishu(adapter: FeishuAdapter): Promise<() => Promise<void>> {
  const scope = Scope.makeUnsafe();
  await feishuRuntime.runPromise(adapter.open.pipe(Scope.provide(scope)));
  return () => feishuRuntime.runPromise(Scope.close(scope, Exit.void));
}

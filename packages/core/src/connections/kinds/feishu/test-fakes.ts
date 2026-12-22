// Runs the Feishu connection for tests that hold its adapter directly.

import { Exit, Scope } from "effect";
import type { FeishuAdapter } from "./feishu.js";
import { feishuRuntime } from "./run.js";

/** Opens `adapter`'s long connection. Resolves once it is up, with what stops it. */
export async function startFeishu(adapter: FeishuAdapter): Promise<() => Promise<void>> {
  const scope = Scope.makeUnsafe();
  await feishuRuntime.runPromise(adapter.open.pipe(Scope.provide(scope)));
  return () => feishuRuntime.runPromise(Scope.close(scope, Exit.void));
}

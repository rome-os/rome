// Where an actor's Effects meet callers outside Effect.

import { Effect } from "effect";
import type { AccountSession } from "../service.js";
import type { Act, Actor } from "../types.js";
import { settled } from "./talker.js";

/** `actor`, a kind's own or its service's open account, as its callers use it. `guard` runs each call to the platform and
 *  sees what it fails with. */
export function actOf(
  actor: Actor & Partial<AccountSession>,
  guard: <A>(call: () => Promise<A>) => Promise<A>,
): Act {
  const { pull, watch, callTool } = actor;
  return {
    operations: () => actor.operations?.() ?? [],
    invoke: (call) =>
      guard(() =>
        settled(
          actor.invoke?.(call) ?? Effect.fail(new Error(`Unknown operation "${call.operation}".`)),
        ),
      ),
    ...(callTool
      ? { callTool: (name, args, signal) => guard(() => settled(callTool(name, args), signal)) }
      : {}),
    ...(pull
      ? {
          pull: {
            address: (signal) => guard(() => settled(pull.address(), signal)),
            list: ({ signal, ...ask }) => guard(() => settled(pull.list(ask), signal)),
            read: (ids, signal, opts) => guard(() => settled(pull.read(ids, opts), signal)),
            ...(pull.backgroundWaitMs ? { backgroundWaitMs: pull.backgroundWaitMs } : {}),
          },
        }
      : {}),
    ...(watch
      ? {
          watch: {
            start: (ask) => guard(() => settled(watch.start(ask))),
            read: (path, query) => guard(() => settled(watch.read(path, query))),
          },
        }
      : {}),
  };
}

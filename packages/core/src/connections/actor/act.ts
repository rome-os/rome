// Where an actor's Effects meet callers outside Effect.

import { Effect } from "effect";
import type { ServiceClient } from "../service-adapter.js";
import type { Act, Actor } from "../types.js";
import { settled } from "./talker.js";

/** `actor`, a kind's own or its service's open account, as its callers use it. `guard` runs each call to the platform and
 *  sees what it fails with. `following` does the same for `followEvents`, and ends it before the
 *  account is closed. */
export function actOf(
  actor: Actor & Partial<ServiceClient>,
  guard: <A>(call: () => Promise<A>) => Promise<A>,
  following: <A, E>(follow: Effect.Effect<A, E>) => Effect.Effect<A, E> = (follow) => follow,
): Act {
  const { pull, watch, callTool, listTools, followEvents } = actor;
  return {
    invoke: (call) =>
      guard(() =>
        settled(
          actor.invoke?.(call) ?? Effect.fail(new Error(`Unknown operation "${call.operation}".`)),
        ),
      ),
    ...(callTool
      ? { callTool: (name, args, signal) => guard(() => settled(callTool(name, args), signal)) }
      : {}),
    ...(followEvents ? { followEvents: (ask) => following(followEvents(ask)) } : {}),
    ...(listTools ? { listTools: (signal) => guard(() => settled(listTools(), signal)) } : {}),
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

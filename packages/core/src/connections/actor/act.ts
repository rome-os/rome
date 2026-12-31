// Where a service client's Effects meet callers outside Effect.

import type { Effect } from "effect";
import type { ServiceClient } from "../service-adapter.js";
import type { Act } from "../types.js";
import { settled } from "./messaging-client.js";

/** The open `client` of an account, as its callers use it. `guard` runs each call to the
 *  platform and sees what it fails with. `following` does the same for `followEvents`, and
 *  ends it before the account is closed. */
export function actOf(
  { callTool, listTools, followEvents }: ServiceClient,
  guard: <A>(call: () => Promise<A>) => Promise<A>,
  following: <A, E>(follow: Effect.Effect<A, E>) => Effect.Effect<A, E> = (follow) => follow,
): Act {
  return {
    callTool: (name, args, signal) => guard(() => settled(callTool(name, args), signal)),
    followEvents: (ask) => following(followEvents(ask)),
    ...(listTools ? { listTools: (signal) => guard(() => settled(listTools(), signal)) } : {}),
  };
}

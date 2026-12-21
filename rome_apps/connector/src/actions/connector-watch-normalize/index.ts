import {
  defineAction,
  z,
  type Action,
  type ActionConfig,
  type AppActionRuntimeDeps,
} from "@rome-os/app-runtime";
import { liveWatchEnv } from "../../watch/env.js";
import { followedAdapterOf, isRetired } from "../../watch/registry.js";

const inputSchema = z.object({
  source: z.string(),
  eventName: z.string(),
  payload: z.record(z.string(), z.unknown()),
  account: z.string().min(1),
  kinds: z.array(z.string()),
});

export function createAction(config: ActionConfig, deps: AppActionRuntimeDeps): Action {
  return defineAction({
    config,
    schema: inputSchema,
    execute: async ({ source, eventName, payload, account, kinds }) => {
      // A retired source's events reach no follow, whatever routine still fires.
      if (isRetired(source)) return { status: "ok", data: { keep: false, reason: "not followed" } };
      const adapter = followedAdapterOf(source);
      // A read the event needed may fail. It throws on, so the routine that
      // runs the follower retries the event; an answer of error is final.
      const data = await adapter?.normalize(liveWatchEnv(deps), {
        eventName,
        payload,
        account,
        kinds,
      });
      if (data) return { status: "ok", data };
      return { status: "error", error: `Rome cannot read ${eventName} for "${source}".` };
    },
  });
}

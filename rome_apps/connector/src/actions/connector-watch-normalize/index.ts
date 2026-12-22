import {
  defineAction,
  z,
  type Action,
  type ActionConfig,
  type AppActionRuntimeDeps,
} from "@rome-os/app-runtime";

export function createAction(config: ActionConfig, _deps: AppActionRuntimeDeps): Action {
  return defineAction({
    config,
    schema: z.object({}),
    // Whatever routine of an old follow still fires.
    execute: async () => ({ status: "ok", data: { keep: false, reason: "not followed" } }),
  });
}

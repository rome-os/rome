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
    schema: z.object({ source: z.string() }),
    execute: async ({ source }) => ({
      status: "error",
      error: `Rome cannot follow "${source}" through the Connector.`,
    }),
  });
}

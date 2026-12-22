import {
  defineAction,
  z,
  type Action,
  type ActionConfig,
  type AppActionRuntimeDeps,
} from "@rome-os/app-runtime";
import { EventsRepo } from "../../api/events-repo.js";
import { publishPendingEvents } from "../../api/process-webhook.js";

export function createAction(config: ActionConfig, deps: AppActionRuntimeDeps): Action {
  return defineAction({
    config,
    schema: z.object({}),
    execute: async () => {
      const { db, log, runAction } = deps.appContext;
      await publishPendingEvents(new EventsRepo(db), (name, args) => runAction(name, args), log);
      return { status: "ok", data: {} };
    },
  });
}

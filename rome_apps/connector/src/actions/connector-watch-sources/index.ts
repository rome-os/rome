import {
  defineAction,
  z,
  type Action,
  type ActionConfig,
  type AppActionRuntimeDeps,
} from "@rome-os/app-runtime";
import { EventsRepo } from "../../api/events-repo.js";
import { publishPendingEvents } from "../../api/process-webhook.js";
import { liveWatchEnv } from "../../watch/env.js";
import { retiredSources } from "../../watch/registry.js";
import { composioServices } from "../../watch/shared/composio-services.js";

export function createAction(config: ActionConfig, deps: AppActionRuntimeDeps): Action {
  return defineAction({
    config,
    schema: z.object({}),
    execute: async () => {
      const { db, log, runAction } = deps.appContext;
      // Core reads the sources after boot and every few hours, so an event that
      // could not be published goes out even when no other delivery comes.
      await publishPendingEvents(
        new EventsRepo(db),
        (name, args) => runAction(name, args),
        log,
      ).catch((error: unknown) =>
        log.error("event outbox drain failed", {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      const accounts = await liveWatchEnv(deps)
        .composio.accounts()
        .catch(() => []);
      return {
        status: "ok",
        data: { services: composioServices(accounts), watch: [], retires: retiredSources() },
      };
    },
  });
}

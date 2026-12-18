import type { AppStartedHook, AppStartedHookDeps } from "@rome-os/app-runtime";
import { EventsRepo } from "../../api/events-repo.js";
import { drainAtStartup } from "../../api/process-webhook.js";

export function createHook({ appContext: ctx }: AppStartedHookDeps): AppStartedHook {
  return {
    onAppStarted: (_event, signal?: AbortSignal) =>
      signal &&
      drainAtStartup(
        new EventsRepo(ctx.db),
        (name, args) => ctx.runAction(name, args),
        ctx.log,
        signal,
      ),
  };
}

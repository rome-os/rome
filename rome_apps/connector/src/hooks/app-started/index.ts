import { context, ROOT_CONTEXT } from "@opentelemetry/api";
import type { AppStartedHook, AppStartedHookDeps } from "@rome-os/app-runtime";
import { EventsRepo } from "../../api/events-repo.js";
import { pollOutbox } from "../../api/process-webhook.js";

export function createHook({ appContext: ctx }: AppStartedHookDeps) {
  return {
    onAppStarted: (_event, signal?: AbortSignal) => {
      if (!signal) return;
      // End the startup span now. Give later publishes their own traces while
      // keeping the host’s hook recursion guard in force.
      void context
        .with(ROOT_CONTEXT, () =>
          pollOutbox(
            new EventsRepo(ctx.db),
            (name, args) => ctx.runAction(name, args),
            ctx.log,
            signal,
          ),
        )
        .catch((error) => ctx.log.error("outbox poller stopped", { error: String(error) }));
    },
  } satisfies AppStartedHook;
}

import type { AppStartedHook, AppStartedHookDeps } from "@rome-os/app-runtime";
import { EventsRepo } from "../../api/events-repo.js";
import { publishPendingEvents } from "../../api/process-webhook.js";

/** The first wait after a failed publish (`publishRetryDelayMs`), so a retry is at most this late. */
const DRAIN_INTERVAL_MS = 60_000;

/** The running timer. Each app start imports this module anew, so the timer to replace is kept on the process. */
const TIMER_KEY = Symbol.for("rome.connector.outboxTimer");
const timers = globalThis as { [TIMER_KEY]?: ReturnType<typeof setInterval> };

/**
 * Publishes the stored events that are still owed, at start and then at an
 * interval. A delivery drains the outbox too, but after a restart or a failed
 * publish the next one may be long in coming.
 */
export function createHook({ appContext, logger }: AppStartedHookDeps): AppStartedHook {
  return {
    async onAppStarted() {
      const events = new EventsRepo(appContext.db);
      const drain = () =>
        publishPendingEvents(
          events,
          (name, args) => appContext.runAction(name, args),
          logger,
        ).catch((error: unknown) =>
          logger.error("event outbox drain failed", {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      clearInterval(timers[TIMER_KEY]);
      timers[TIMER_KEY] = setInterval(() => void drain(), DRAIN_INTERVAL_MS);
      timers[TIMER_KEY].unref();
      await drain();
    },
  };
}

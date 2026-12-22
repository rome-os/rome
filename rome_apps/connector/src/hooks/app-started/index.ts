import type { AppStartedHook, AppStartedHookDeps } from "@rome-os/app-runtime";
import { EventsRepo } from "../../api/events-repo.js";

/** The first wait after a failed publish (`publishRetryDelayMs`), so a retry is at most this late. */
const RETRY_INTERVAL_MS = 60_000;

/** The running timer. Each app start imports this module anew, so the timer to replace is kept on the process. */
const TIMER_KEY = Symbol.for("rome.connector.outboxTimer");
const timers = globalThis as { [TIMER_KEY]?: ReturnType<typeof setInterval> };

/**
 * Publishes the stored events that are still owed, at start and then at an
 * interval. A delivery drains the outbox too, but after a restart or a failed
 * publish the next one may be long in coming.
 *
 * It publishes through the app's own action. The timer outlives a disabled
 * app, whose actions are gone. It stops then, and an owed event waits for the
 * next start.
 */
export function createHook({ appContext, logger }: AppStartedHookDeps): AppStartedHook {
  return {
    async onAppStarted() {
      const events = new EventsRepo(appContext.db);
      const publishOwed = async () => {
        try {
          if (await events.hasOwed(new Date()))
            await appContext.runAction("connector:connector_publish_owed", {});
        } catch (error) {
          if ((error as { code?: unknown })?.code === "not_found") {
            clearInterval(timers[TIMER_KEY]);
            return;
          }
          logger.warn("owed events not published", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      };
      clearInterval(timers[TIMER_KEY]);
      timers[TIMER_KEY] = setInterval(() => void publishOwed(), RETRY_INTERVAL_MS);
      timers[TIMER_KEY].unref();
      await publishOwed();
    },
  };
}

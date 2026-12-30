import type { Routine } from "./types.js";

/**
 * A TriggerProvider watches for a specific trigger type and calls `fire`
 * when the trigger condition is met.
 */
export interface TriggerProvider {
  readonly type: string;

  /** Start watching for this routine's trigger. Resolves once persistent
   * activation state (e.g. nextRunAt) has been committed. A provider that
   * stores state after a fire (a schedule's next run) calls `settled` once it
   * has, so whoever reads the routine then reads it whole. */
  activate(
    routine: Routine,
    fire: (payload: Record<string, unknown>) => Promise<void>,
    settled?: () => void,
  ): Promise<void>;

  /** Stop watching for a specific routine. */
  deactivate(routineId: string): void;

  /** The account that an active routine's trigger names was put in it just now. */
  accountNamed?(routineId: string): void;

  /** Why nothing can fire an active routine now, in words for an agent. Absent while it can. */
  brokenReason?(routineId: string): string | undefined;

  /** Cleanup all watchers, as Rome shuts down. */
  stop(): void;
}

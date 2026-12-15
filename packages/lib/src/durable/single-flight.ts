// One piece of work runs once at a time under a name, and callers that arrive
// while it runs share its result. In memory only. Contract: rome-os/rome#3411
// D21 to D28.

import { systemClock, timerWakeup, type Clock, type Wakeup } from "./ports.js";

export class SingleFlightTimeout extends Error {
  constructor(key: string, ms: number) {
    super(`"${key}" ran longer than ${ms} ms`);
    this.name = "SingleFlightTimeout";
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;

export interface SingleFlightOptions {
  /** How long one run may take before it counts as failed. 30 seconds unless given. */
  timeoutMs?: number;
  clock?: Clock;
  wakeup?: Wakeup;
}

/**
 * Shares one run of the work under each name among the callers that arrive
 * while it runs. The name must hold every input that changes the result, and
 * the result must suit any caller. A caller that must see a change it just
 * made does not join: the run it would join may have read the state before
 * that change.
 */
export class SingleFlight<T> {
  private readonly running = new Map<string, Promise<T>>();
  private readonly timeoutMs: number;
  private readonly clock: Clock;
  private readonly wakeup: Wakeup;

  constructor(options: SingleFlightOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.clock = options.clock ?? systemClock;
    this.wakeup = options.wakeup ?? timerWakeup;
  }

  /**
   * Starts `work` under `key`, or joins the run already under it. Resolves
   * with that run's result and rejects with its error, the same for every
   * caller. A run past its time limit rejects with {@link SingleFlightTimeout}
   * and aborts the signal `work` was given. The next call after a run ends
   * starts a new run.
   */
  run(key: string, work: (signal: AbortSignal) => Promise<T>, timeoutMs?: number): Promise<T> {
    const current = this.running.get(key);
    if (current) return current;
    const limit = timeoutMs ?? this.timeoutMs;
    const abort = new AbortController();
    const shared = new Promise<T>((resolve, reject) => {
      // The record goes before the outcome is handed out: a waiter resumes
      // only after `resolve` or `reject`, and by then a call under `key`
      // starts a new run instead of joining the finished one.
      const end = (settle: () => void) => {
        if (this.running.get(key) === shared) this.running.delete(key);
        cancelTimer();
        settle();
      };
      const cancelTimer = this.wakeup.at(this.clock.now() + limit, () => {
        const error = new SingleFlightTimeout(key, limit);
        abort.abort(error);
        end(() => reject(error));
      });
      let started: Promise<T>;
      try {
        started = work(abort.signal);
      } catch (err) {
        started = Promise.reject(err);
      }
      started.then(
        (value) => {
          if (!abort.signal.aborted) end(() => resolve(value));
        },
        (err: unknown) => {
          if (!abort.signal.aborted) end(() => reject(err));
        },
      );
    });
    this.running.set(key, shared);
    return shared;
  }

  isRunning(key: string): boolean {
    return this.running.has(key);
  }

  /** Waits until no run is in progress, including runs that start while it waits. */
  async idle(): Promise<void> {
    while (this.running.size > 0) {
      await Promise.allSettled([...this.running.values()]);
    }
  }
}

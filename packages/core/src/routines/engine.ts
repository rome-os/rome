import { context as otelContext, ROOT_CONTEXT } from "@opentelemetry/api";
import { v4 as uuid } from "uuid";
import type { TriggerProvider } from "./trigger-provider.js";
import type { Routine, RoutineRunStatus } from "./types.js";
import type { RoutinesRepository } from "../db/repositories/routines.js";
import { toRoutine } from "../db/repositories/routines.js";
import type { RoutineRunsRepository } from "../db/repositories/routine-runs.js";
import type { ActionEngine, ActionRunContext } from "../apps/actions/engine.js";
import { createLogger } from "../logger.js";
import { withRomeSpan } from "../telemetry.js";
import { runWithoutHookInvocationContext } from "../core/hook-recursion.js";
import { actionExecutionContext } from "../apps/actions/context.js";
import { replayContext } from "../apps/actions/replay.js";
import { runWithoutSession } from "../telemetry-context.js";
import type { Clock, ClockTimer } from "../lib/clock.js";
import {
  actingInBackground,
  currentSessionActor,
  withoutSessionActor,
  type SessionActor,
} from "../access/session-actor.js";

/** What fired a Run now pressed by no person: the agent, or a CLI over loopback. */
export const RUN_NOW_IN_BACKGROUND = "run_now_background";

const log = createLogger("routine-engine");

// Matched by name, as apps/context.ts does, so the routine engine needs no
// runtime import of the action engine.
function isActionNotFound(err: unknown): boolean {
  return err instanceof Error && err.name === "ActionNotFoundError";
}

/** What a run of a routine that keeps no trigger payload records instead of it. */
export function payloadSize(payload: Record<string, unknown>): Record<string, unknown> {
  return { omitted: true, bytes: JSON.stringify(payload).length };
}

export class RoutineEngine {
  private providers = new Map<string, TriggerProvider>();
  private retryTimers = new Set<ClockTimer>();
  /** Each active routine, as its trigger and its fires read it. */
  private readonly active = new Map<string, Routine>();
  private changeListeners = new Set<(routineId: string) => void>();
  // rootExecutionIds we've asked the action engine to kill. dispatch's catch
  // consults this so a guardian-requested stop is recorded as "cancelled"
  // (not "error") and is never retried.
  private cancellingExecutions = new Set<string>();
  // rootExecutionIds whose run is recorded but whose root the action engine
  // cannot cancel yet. A stop in that window has nothing to kill, so it leaves
  // its marker: dispatch checks it before starting the action, and cancels the
  // root once the action engine accepts it.
  private admitting = new Set<string>();

  constructor(
    private routinesRepo: RoutinesRepository,
    private routineRunsRepo: RoutineRunsRepository,
    private actionEngine: ActionEngine,
    /** Delay before retrying after a failed action. `0` disables retry. */
    private retryDelayMs: number,
    /** Time source for run durations, lastFiredAt, and the retry timer. */
    private clock: Clock,
    /**
     * Who a routine from before `createdBy` acts for: its chat's owner.
     * Absent, such a routine acts for no one.
     */
    private legacyActorOf: (routine: Routine) => Promise<SessionActor | undefined> = async () =>
      undefined,
  ) {}

  /**
   * The person a fire acts for: who created the routine, read from its stored
   * row at each fire, so however a routine was activated its fires act for
   * that person. Never anyone ambient. The guardian acts through loopback, not
   * their session cookie: no message of theirs started the fire, so its usage
   * is labelled as Rome's own work.
   */
  private async actorOf(routine: Routine): Promise<SessionActor | undefined> {
    const creator = await this.routinesRepo.creatorOf(routine.id);
    if (creator === undefined) return undefined;
    const actor = creator === null ? await this.legacyActorOf(routine) : creator;
    if (!actor || actor.kind === "anonymous") return undefined;
    return actingInBackground(actor);
  }

  registerProvider(type: string, provider: TriggerProvider): void {
    this.providers.set(type, provider);
    log.info("trigger provider registered", { type });
  }

  /** Whether the engine can execute routines of this trigger type. The API
   * uses this to fail-closed on triggers we have no provider for, rather
   * than persisting a routine that will silently never fire. */
  hasProvider(type: string): boolean {
    return this.providers.has(type);
  }

  async start(): Promise<void> {
    const rows = await this.routinesRepo.findEnabled();
    for (const row of rows) {
      const routine = toRoutine(row);
      await this.activate(routine);
    }
    log.info("routine engine started", { routineCount: rows.length });
  }

  /**
   * Calls `listener` with a routine's id when it is activated, deactivated,
   * fires, settles a run now or has its runs stopped, so a reader of pending
   * routines or their last runs (a task's next check, a chat's task list)
   * reads again.
   * Returns the unsubscribe.
   */
  onChange(listener: (routineId: string) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private changed(routineId: string): void {
    for (const listener of this.changeListeners) {
      try {
        listener(routineId);
      } catch (error) {
        log.warn("routine change listener failed", {
          routineId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  async activate(given: Routine): Promise<void> {
    const routine = { ...given };
    const provider = this.providers.get(routine.trigger.type);
    if (!provider) {
      log.warn("no provider for trigger type", {
        routineId: routine.id,
        triggerType: routine.trigger.type,
      });
      return;
    }
    this.active.set(routine.id, routine);
    await provider.activate(
      routine,
      async (payload) => {
        // A trigger fire ignores the dispatch outcome (it's surfaced via the run
        // record); only the manual runNow() path reads the return value.
        try {
          await this.dispatch(routine, payload);
        } finally {
          this.changed(routine.id);
        }
      },
      // A schedule stores its next run after the fire: told again then.
      () => this.changed(routine.id),
    );
    this.changed(routine.id);
  }

  /** Has each active one of `named` use the accounts it now names, from its next fire on.
   * Its trigger is not set up again, so a fire that is due comes once. */
  takeAccounts(named: readonly Routine[]): void {
    for (const { id, account, trigger, args } of named) {
      const routine = this.active.get(id);
      if (!routine) continue;
      Object.assign(routine, { account, trigger, args });
      this.providers.get(trigger.type)?.accountNamed?.(id);
    }
  }

  /** Why nothing can fire the routine now though it is on, such as a service that sends its
   * event no more. It is known from this run of Rome alone. */
  brokenReason(routineId: string): string | undefined {
    const routine = this.active.get(routineId);
    return routine && this.providers.get(routine.trigger.type)?.brokenReason?.(routineId);
  }

  /** Re-activate every enabled floating schedule so it picks up a new guardian
   * timezone. Floating is the default, so this is every schedule
   * whose tzMode is not the explicit `fixed`. Called from the settings write
   * path when `guardianTimezone` changes. `activate()` tears down the old croner
   * job and recomputes `nextRun` from now, so this never double-fires or replays
   * a missed occurrence. Explicitly-`fixed` (absolute-zone) routines and other
   * trigger types are left untouched — their zone is, by definition, not the
   * guardian's. */
  async reactivateFloating(): Promise<void> {
    const rows = await this.routinesRepo.findEnabled();
    let count = 0;
    for (const row of rows) {
      const routine = toRoutine(row);
      if (routine.trigger.type === "schedule" && routine.trigger.tzMode !== "fixed") {
        await this.activate(routine);
        count++;
      }
    }
    if (count > 0) {
      log.info("re-activated floating routines after timezone change", { count });
    }
  }

  // Async to match the `RoutineEngine` surface a worker reaches over RPC; the
  // provider teardown below is synchronous, so this resolves immediately in the
  // main process.
  async deactivate(routineId: string): Promise<void> {
    this.active.delete(routineId);
    for (const provider of this.providers.values()) {
      provider.deactivate(routineId);
    }
    this.changed(routineId);
  }

  /** Fire a routine's action immediately, out of band from its trigger — the
   * "try run now" path. Reuses the same dispatch flow as a real fire (records a
   * routine_run, runs through the action engine, surfaces pending_approval), so
   * the run shows up in history exactly like a scheduled one. Differences from a
   * trigger fire: an empty payload (no trigger produced it), no `lastFiredAt`
   * bump (that's schedule bookkeeping), and no background retry on failure — a
   * manual run reports its outcome to the caller instead of queuing a retry.
   * Works regardless of `enabled` so a guardian can test a disabled routine.
   *
   * `payload` is the trigger payload to dispatch with — empty by default (a
   * "try run now" reproduces a bare fire). A caller can pass one to drive a
   * `manual` routine with input, surfaced to the action under
   * `__triggerPayload` exactly like a real trigger's payload.
   *
   * `onStarted` is told the run's id once its record exists, for a caller that
   * reports the start rather than waiting for the outcome. */
  async runNow(
    routineId: string,
    payload: Record<string, unknown> = {},
    onStarted?: (runId: string) => void,
  ): Promise<{ runId: string; status: RoutineRunStatus; error?: string }> {
    const row = await this.routinesRepo.findById(routineId);
    if (!row) throw new Error(`routine not found: ${routineId}`);
    // The run acts for the routine's creator; whether a person pressed Run now
    // is kept apart, as what fired it, for usage attribution.
    const presser = await currentSessionActor();
    const byPerson =
      presser?.kind === "visitor" ||
      presser?.kind === "community" ||
      (presser?.kind === "guardian" && presser.via === "cookie");
    try {
      return await this.dispatch(toRoutine(row), payload, {
        manual: byPerson ? "person" : "background",
        onStarted,
      });
    } finally {
      this.changed(routineId);
    }
  }

  /** Stop a routine's running run(s), forcing each to a terminal "cancelled".
   * Handles both an in-flight run (best-effort kill of the action's subprocess;
   * dispatch's catch then records it cancelled, not error, and skips retry) and
   * a "running" run with no live process to kill (repair the status directly).
   * Two correctness points:
   *  - Cancels EVERY running run, not just the newest row: runs aren't serialized
   *    per routine, so an older run can still be live after a newer one finished.
   *  - Does NOT touch `pending_approval` runs. They have no live process, and
   *    marking them cancelled would be cosmetic — a later approval would still
   *    execute the action. Stopping those is the approval flow's responsibility.
   * Returns whether anything was stopped, and whether a live process was killed. */
  async cancelRun(routineId: string): Promise<{ stopped: boolean; killedLiveProcess: boolean }> {
    const running = await this.routineRunsRepo.findRunningByRoutineId(routineId);
    if (running.length === 0) {
      return { stopped: false, killedLiveProcess: false };
    }

    let killedLiveProcess = false;
    for (const run of running) {
      // Mark first so dispatch's catch (if this run is still in flight here)
      // treats the imminent rejection as a cancellation rather than a failure.
      this.cancellingExecutions.add(run.executionId);
      const killed = await this.actionEngine.cancel(run.executionId);
      if (killed) {
        killedLiveProcess = true;
      } else if (this.admitting.has(run.executionId)) {
        // Not started yet: dispatch finds the marker and starts nothing.
      } else {
        // Nothing live to kill (stale run): drop the marker and repair the
        // status ourselves — no dispatch is awaiting to do it.
        this.cancellingExecutions.delete(run.executionId);
      }
      await this.routineRunsRepo.updateStatus(run.id, { status: "cancelled" });
    }

    this.changed(routineId);
    log.info("routine runs cancelled", {
      routineId,
      count: running.length,
      killedLiveProcess,
    });
    return { stopped: true, killedLiveProcess };
  }

  /** A routine fire is its own root. Event-bus subscribers run in the
   * publisher's async context; without exiting it, the run (and any retry timer
   * it schedules) would nest under the publishing action and inherit its
   * agentName. */
  private dispatch(
    routine: Routine,
    payload: Record<string, unknown>,
    opts: { manual?: "person" | "background"; onStarted?: (runId: string) => void } = {},
  ): Promise<{ runId: string; status: RoutineRunStatus; error?: string }> {
    // A fire is a new root in every sense. The trigger that fires it was
    // registered from inside the action that created the routine, and a timer
    // inherits that action's async context: its replay store, its execution
    // store, its trace span and the session id of the turn that created it.
    // Leaving all four keeps a fire from reading as a nested call, from
    // parenting its span under a long-ended action and from being attributed
    // to a session it does not belong to. Nor does it act for whoever's
    // request is ambient: it acts for the routine's own person (`actorOf`).
    return otelContext.with(ROOT_CONTEXT, () =>
      replayContext.exit(() =>
        actionExecutionContext.exit(() =>
          withoutSessionActor(() =>
            runWithoutSession(() => this.dispatchAsRoot(routine, payload, opts)),
          ),
        ),
      ),
    );
  }

  /**
   * Asked before a routine fires on its trigger: a fire it turns down does
   * not run. A run someone asked for is not asked about.
   */
  private fireGate: ((routine: Routine) => Promise<boolean>) | null = null;

  /** Sets the gate a trigger's fire passes first; null removes it. */
  setFireGate(gate: ((routine: Routine) => Promise<boolean>) | null): void {
    this.fireGate = gate;
  }

  private async dispatchAsRoot(
    routine: Routine,
    payload: Record<string, unknown>,
    opts: { manual?: "person" | "background"; onStarted?: (runId: string) => void },
  ): Promise<{ runId: string; status: RoutineRunStatus; error?: string }> {
    if (!opts.manual && this.fireGate && !(await this.fireGate(routine).catch(() => true))) {
      log.info("routine fire turned down", { routineId: routine.id, name: routine.name });
      return { runId: "", status: "cancelled" };
    }
    const startTime = this.clock.now().getTime();

    // Pre-generate a rootExecutionId so the routine run links to the action
    // execution tree. The ActionEngine uses context.rootExecutionId when
    // provided instead of generating its own.
    const rootExecutionId = uuid();

    const keep = routine.keepTriggerPayload !== false;
    const runId = await this.routineRunsRepo.create({
      routineId: routine.id,
      executionId: rootExecutionId,
      status: "running",
      // A routine that keeps no payload records only its size.
      payload: keep ? payload : payloadSize(payload),
      firedBy:
        opts.manual === "person"
          ? "run_now"
          : opts.manual === "background"
            ? RUN_NOW_IN_BACKGROUND
            : routine.trigger.type,
    });
    this.admitting.add(rootExecutionId);
    opts.onStarted?.(runId);

    // Captured inside the span callback and returned to the caller so a manual
    // "run now" can report the outcome. Defaults to error so an unexpected throw
    // before assignment surfaces as a failure rather than a silent success.
    let outcome: { status: RoutineRunStatus; error?: string } = { status: "error" };

    await withRomeSpan(
      `routine:${routine.name}`,
      {
        "rome.routine.id": routine.id,
        "rome.routine.name": routine.name,
        "rome.routine.trigger_type": routine.trigger.type,
        "rome.routine.action": routine.actionName,
      },
      async () => {
        log.info("routine fired", {
          routineId: routine.id,
          name: routine.name,
          action: routine.actionName,
        });

        const mergedArgs = { ...routine.args, __triggerPayload: payload };
        const actor = await this.actorOf(routine);
        // A routine fire holds no action worker, so it can wait out a busy pool.
        const context: ActionRunContext = {
          initiator: `routine:${routine.name}`,
          account: routine.account,
          ...(actor ? { actor } : {}),
          // The root row takes the run's id, so an approval of this fire finds
          // it (and the person it acted for) under its root execution id.
          executionId: rootExecutionId,
          rootExecutionId,
          whenWorkersBusy: "queue",
          ...(keep ? {} : { omitFromRecord: ["__triggerPayload"] }),
        };

        if (this.cancellingExecutions.delete(rootExecutionId)) {
          outcome = { status: "cancelled" };
          log.info("routine run stopped before it started", {
            routineId: routine.id,
            name: routine.name,
          });
          return;
        }

        // The action engine records the root before it can cancel it. A stop
        // in that time is carried out once the root is accepted, after the
        // engine has registered it (setImmediate runs after that).
        const accepted = () => {
          this.admitting.delete(rootExecutionId);
          if (this.cancellingExecutions.has(rootExecutionId)) {
            setImmediate(() => void this.actionEngine.cancel(rootExecutionId));
          }
        };

        try {
          const result = await runWithoutHookInvocationContext(() =>
            this.actionEngine.run(
              routine.actionName,
              mergedArgs,
              context,
              undefined,
              undefined,
              accepted,
            ),
          );
          const durationMs = this.clock.now().getTime() - startTime;
          // An action that runs in main cannot be cancelled, so a stop that came
          // while it was set up did not stop it; its outcome stands.
          this.cancellingExecutions.delete(rootExecutionId);

          // The action engine returns a structured `{status:"error"}` for a
          // domain failure that didn't throw (the catch below handles thrown
          // exceptions). Record it as a failed run rather than a silent success:
          // otherwise the run header reads "success" while the execution trace
          // shows the failing leaf. No background retry here — a returned error
          // is the action deliberately reporting failure, so only thrown
          // (transient) errors take the retry path.
          let status: RoutineRunStatus;
          if (result.status === "pending_approval") status = "pending_approval";
          else if (result.status === "error") status = "error";
          else status = "success";

          const error = result.status === "error" ? result.error : undefined;
          outcome = error !== undefined ? { status, error } : { status };
          await this.routineRunsRepo.updateStatus(runId, {
            status,
            durationMs,
            ...(error !== undefined ? { error } : {}),
          });

          if (status === "error") {
            log.warn("routine action returned an error", {
              routineId: routine.id,
              name: routine.name,
              error,
            });
          } else {
            log.info("routine execution succeeded", {
              routineId: routine.id,
              name: routine.name,
            });
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const errorMsg = isActionNotFound(err)
            ? `${message}. It may have been renamed or removed. If this keeps happening, set the routine's action again.`
            : message;
          const durationMs = this.clock.now().getTime() - startTime;

          // A guardian-requested stop kills the action's subprocess, which
          // surfaces here as a rejection. That's not a failure: record it as
          // cancelled and never retry. (cancelRun already nudged the row to
          // cancelled too; this keeps it consistent and stops the retry path.)
          if (this.cancellingExecutions.delete(rootExecutionId)) {
            outcome = { status: "cancelled" };
            await this.routineRunsRepo.updateStatus(runId, {
              status: "cancelled",
              durationMs,
            });
            log.info("routine run stopped by guardian", {
              routineId: routine.id,
              name: routine.name,
            });
          } else {
            outcome = { status: "error", error: errorMsg };
            await this.routineRunsRepo.updateStatus(runId, {
              status: "error",
              durationMs,
              error: errorMsg,
            });

            // A manual "run now" reports the failure to its caller; queuing a
            // background retry would surprise a guardian who just clicked once.
            if (opts.manual) {
              log.warn("manual routine run failed (no retry)", {
                routineId: routine.id,
                name: routine.name,
                error: errorMsg,
              });
            } else if (isActionNotFound(err)) {
              // An action leaves the registry when its app is uninstalled or
              // fails to load, and it does not come back within the retry
              // delay. The routine stays enabled so it recovers on its next
              // fire once the action is registered again.
              // The error names the missing action, which can be one the
              // routine's action calls rather than the routine's own.
              log.warn("an action the routine runs is not registered, skipping retry", {
                routineId: routine.id,
                name: routine.name,
                action: routine.actionName,
                error: errorMsg,
              });
            } else if (this.retryDelayMs > 0) {
              log.warn("routine execution failed, scheduling retry", {
                routineId: routine.id,
                name: routine.name,
                retryDelayMs: this.retryDelayMs,
                error: errorMsg,
              });

              const timer: ClockTimer = this.clock.setTimeout(() => {
                this.retryTimers.delete(timer);
                void withRomeSpan(
                  `routine_retry:${routine.name}`,
                  {
                    "rome.routine.id": routine.id,
                    "rome.routine.name": routine.name,
                    "rome.routine.action": routine.actionName,
                  },
                  async () => {
                    try {
                      const retryResult = await runWithoutHookInvocationContext(() =>
                        this.actionEngine.run(routine.actionName, mergedArgs, {
                          initiator: `routine:${routine.name}`,
                          account: routine.account,
                          ...(actor ? { actor } : {}),
                          whenWorkersBusy: "queue",
                          // A retry keeps the payload out of its record, as the first try did.
                          ...(keep ? {} : { omitFromRecord: ["__triggerPayload"] }),
                        }),
                      );
                      if (retryResult.status === "error") {
                        log.warn("routine retry returned an error", {
                          routineId: routine.id,
                          name: routine.name,
                          error: retryResult.error,
                        });
                      } else {
                        log.info("routine retry succeeded", {
                          routineId: routine.id,
                          name: routine.name,
                        });
                      }
                    } catch (retryErr) {
                      const retryFields = {
                        routineId: routine.id,
                        name: routine.name,
                        error: retryErr instanceof Error ? retryErr.message : String(retryErr),
                      };
                      if (isActionNotFound(retryErr)) {
                        log.warn("routine retry found the action unregistered", retryFields);
                      } else {
                        log.error("routine retry failed", retryFields);
                      }
                    }
                  },
                );
              }, this.retryDelayMs);
              this.retryTimers.add(timer);
            } else {
              log.warn("routine execution failed (retries disabled)", {
                routineId: routine.id,
                name: routine.name,
                error: errorMsg,
              });
            }
          }
        }

        // Only for real trigger fires — a manual "run now" is out of band from
        // the schedule, so bumping lastFiredAt here would misreport when the
        // routine last fired on its own.
        if (!opts.manual) {
          await this.routinesRepo.updateLastFired(routine.id, this.clock.now());
        }
      },
    ).finally(() => this.admitting.delete(rootExecutionId));

    return { runId, ...outcome };
  }

  stop(): void {
    for (const provider of this.providers.values()) {
      provider.stop();
    }
    for (const timer of this.retryTimers) {
      this.clock.clearTimeout(timer);
    }
    this.retryTimers.clear();
    log.info("routine engine stopped");
  }
}

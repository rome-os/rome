import { isDeepStrictEqual } from "node:util";
import { Cron } from "croner";
import { withoutSessionActor } from "../access/session-actor.js";
import type { TriggerProvider } from "./trigger-provider.js";
import type { EventBusTrigger, EventFilterCondition, Routine } from "./types.js";
import type { RoutinesRepository } from "../db/repositories/routines.js";
import { retiredEventError, retiredEventService } from "../events/retired-events.js";
import { EventsError, type Event, type Events } from "../events/events.js";
import { createLogger } from "../logger.js";
import { isDeferWait } from "./defer.js";
import { type EventSource, type ServiceEvents, sourceOf } from "./event-source.js";

const log = createLogger("event-bus-trigger");

interface Registration {
  routine: Routine;
  fire: (payload: Record<string, unknown>) => Promise<void>;
  /** What an event must be, besides being of the trigger's source. */
  filter: EventFilterCondition[];
  /** Removes the routine's own listener. For an event of a service, it also says that the
   * routine wants no more of them, which a shutdown does not mean. */
  stopListening: () => void;
  /** Why the service does not send the events now. */
  brokenReason?: string;
  /** Ends a `once` wait with a deadline when no event came by then. */
  deadline?: Cron;
  /** When that wait ends: an event published later does not settle it. */
  deadlineAt?: Date;
}

/** The deadline a `once` wait from `defer` carries in its args, and what it waits for. */
function deadlineOf(routine: Routine): { at: Date; waitingFor: string | null } | null {
  const args = routine.args as Record<string, unknown> | null;
  if (!args || typeof args !== "object" || typeof args.deadline !== "string") return null;
  const at = new Date(args.deadline);
  if (Number.isNaN(at.getTime())) return null;
  return { at, waitingFor: typeof args.waitingFor === "string" ? args.waitingFor : null };
}

/**
 * Fires routines whose `event-bus` trigger matches a published event. Each
 * active routine has its own listener, so it fires only on events published
 * while it was active: never twice for one event, and never on one published
 * before it was activated or while Rome restarts. A trigger that names a source
 * listens to that, so the service sends its events while the routine is active.
 *
 * A matching routine's action is fired without awaiting completion: a slow
 * downstream action must not stall the publisher's `events.publish` RPC. The
 * RoutineEngine persists each run and owns retry, so durability lives there.
 *
 * A `once` routine fires on its first match and is then disabled. It drops
 * its registration synchronously before firing, so a second matching event
 * can't fire it again. One with a deadline in its args fires at the deadline
 * when no event matched by then, with a payload that says so; a deadline
 * that passed while Rome was down fires when it activates. A `defer` wait
 * on a retired event fires as it activates too, with a payload that says why;
 * any other routine on one never fires.
 */
export class EventBusTriggerProvider implements TriggerProvider {
  readonly type = "event-bus";
  private registrations = new Map<string, Registration>();

  constructor(
    private events: Pick<Events, "listen">,
    private routinesRepo: Pick<RoutinesRepository, "update">,
    private serviceEvents?: ServiceEvents,
  ) {}

  async activate(
    routine: Routine,
    fire: (payload: Record<string, unknown>) => Promise<void>,
  ): Promise<void> {
    this.deactivate(routine.id);
    const trigger = routine.trigger as EventBusTrigger;
    const retired = retiredEventService(trigger.eventName);
    if (retired && !isDeferWait(routine)) {
      log.warn("event-bus routine waits for a retired event", { routineId: routine.id, retired });
      return;
    }
    const registration: Registration = {
      routine,
      fire,
      filter: this.filterOf(trigger),
      stopListening: this.listen(routine, trigger),
    };
    this.registrations.set(routine.id, registration);
    const deadline = trigger.once && !retired ? deadlineOf(routine) : null;
    if (retired) {
      setImmediate(() => {
        if (this.registrations.get(routine.id) === registration) {
          this.fireOnce(routine.id, { eventRetired: true, reason: retiredEventError(retired) });
        }
      });
    }
    if (deadline) {
      const payload = {
        deadlinePassed: true,
        ...(deadline.waitingFor ? { waitingFor: deadline.waitingFor } : {}),
        deadline: deadline.at.toISOString(),
      };
      registration.deadlineAt = deadline.at;
      // An event published before the deadline is handed on at the next turn
      // of the loop; it goes first, and the wait is then over. Only this
      // activation's wait ends here, not one the routine got from activating
      // again in between.
      const endWait = (): void => {
        setImmediate(() => {
          if (this.registrations.get(routine.id) === registration) {
            this.fireOnce(routine.id, payload);
          }
        });
      };
      if (deadline.at.getTime() <= Date.now()) {
        endWait();
      } else {
        // Like a schedule's timer, the deadline's fire acts for no session.
        registration.deadline = withoutSessionActor(
          () => new Cron(deadline.at, { maxRuns: 1 }, endWait),
        );
      }
    }
    log.info("event-bus trigger activated", {
      routineId: routine.id,
      name: routine.name,
      eventName: trigger.eventName,
      ...(trigger.once ? { once: true } : {}),
    });
  }

  /**
   * The listener reads the routine's registration when the event comes, so an
   * event published just before the routine activates again fires the new
   * activation once.
   */
  private listen(routine: Routine, trigger: EventBusTrigger): () => void {
    const source = sourceOf(trigger);
    // An event may have been published just before the routine was given another source.
    const isStillThere = () => {
      const now = this.registrations.get(routine.id)?.routine.trigger;
      const place = now && sourceOf(now);
      return place && source ? isSamePlace(place, source) : place === source;
    };
    if (source) {
      if (!this.serviceEvents) throw new Error("no service sends events here");
      return this.serviceEvents.listen(source, {
        event: (event) => {
          if (isStillThere()) this.onEvent(routine.id, event);
        },
        status: (status) => {
          const registration = this.registrations.get(routine.id);
          // One that this routine had before it was activated again may still be told.
          if (registration?.routine === routine)
            registration.brokenReason = status.state === "broken" ? status.reason : undefined;
          if (status.state === "working") return;
          log.warn("the events a routine waits for do not reach Rome", {
            routineId: routine.id,
            name: routine.name,
            reason: status.reason,
          });
        },
      });
    }
    const { eventName } = trigger;
    try {
      return this.events.listen(eventName, (event) => {
        if (isStillThere()) this.onEvent(routine.id, event);
      });
    } catch (error) {
      if (!(error instanceof EventsError) || error.code !== "invalid_name") throw error;
      // Routine creation lets such a name through, and no event can have it,
      // so the routine stays active and never matches.
      log.warn("event-bus routine waits for an event name no event can have", {
        routineId: routine.id,
        name: routine.name,
        eventName,
      });
      return () => {};
    }
  }

  /** A stored filter may name the source's target once more, as the older form does. The
   * source alone decides that, as a filter would miss a name spelled in another case. */
  private filterOf(trigger: EventBusTrigger): EventFilterCondition[] {
    const event = sourceOf(trigger) && this.serviceEvents?.meant(trigger);
    return (event && "filter" in event ? event.filter : trigger.filter) ?? [];
  }

  deactivate(routineId: string): void {
    const registration = this.registrations.get(routineId);
    registration?.deadline?.stop();
    registration?.stopListening();
    this.registrations.delete(routineId);
  }

  /** Listens to the account's source before it stops the listener that named none, so that
   * the service is asked for nothing new and no event falls between the two. */
  accountNamed(routineId: string): void {
    const registration = this.registrations.get(routineId);
    if (!registration || !sourceOf(registration.routine.trigger)) return;
    const { routine, stopListening } = registration;
    registration.stopListening = this.listen(routine, routine.trigger as EventBusTrigger);
    stopListening();
  }

  brokenReason(routineId: string): string | undefined {
    return this.registrations.get(routineId)?.brokenReason;
  }

  isActive(routineId: string): boolean {
    return this.registrations.has(routineId);
  }

  stop(): void {
    for (const { routine, deadline, stopListening } of this.registrations.values()) {
      deadline?.stop();
      if (!sourceOf(routine.trigger)) stopListening();
    }
    this.registrations.clear();
  }

  private onEvent(routineId: string, event: Event): void {
    const registration = this.registrations.get(routineId);
    if (!registration) return;
    const { routine, fire, filter } = registration;
    const trigger = routine.trigger as EventBusTrigger;
    if (trigger.eventName !== event.topic) return;
    if (trigger.account !== undefined && !isOf(event, trigger.account)) return;
    if (trigger.sourcePattern && !matchesSource(trigger.sourcePattern, event.publisher)) return;
    if (!matchesFilter(filter, event.data)) return;
    if (trigger.once) {
      if (registration.deadlineAt && event.publishedAt > registration.deadlineAt) return;
      this.fireOnce(routine.id, event.data);
      return;
    }
    // Fire-and-forget: the engine records the run and retries on failure.
    void fire(event.data).catch((err) => {
      log.error("event-bus routine fire failed", {
        routineId: routine.id,
        name: routine.name,
        eventName: event.topic,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  /** Settle a `once` routine: drop it synchronously (so a second matching
   * event can't fire it again), persist it as disabled so a restart doesn't
   * re-arm it, then fire. A no-op when already settled. */
  private fireOnce(routineId: string, payload: Record<string, unknown>): void {
    const registration = this.registrations.get(routineId);
    if (!registration) return;
    this.deactivate(routineId);
    const { routine, fire } = registration;
    void (async () => {
      await this.routinesRepo.update(routine.id, { enabled: false });
      await fire(payload);
    })().catch((err) => {
      log.error("one-shot event-bus routine fire failed", {
        routineId: routine.id,
        name: routine.name,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
}

/** Whether the two are the same but for the account, which each event is compared with. */
const isSamePlace = (one: EventSource, other: EventSource): boolean =>
  isDeepStrictEqual({ ...one, account: undefined }, { ...other, account: undefined });

/** Whether the event happened in `account`. Connections adds the account to the data of
 * each event it publishes, and compares names in any case. */
function isOf({ data }: Event, account: string): boolean {
  return typeof data.account === "string" && data.account.toLowerCase() === account.toLowerCase();
}

/** Exact match, or a single `*` wildcard standing for any run of characters
 * (e.g. `connector*`, `*gmail*`, `connector.*.received`). */
export function matchesSource(pattern: string, source: string): boolean {
  if (!pattern.includes("*")) return pattern === source;
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(source);
}

/** Every condition must hold (AND). A condition holds when the payload value at
 * its dot-path, coerced with String(), equals the condition's `equals`. A
 * missing path never equals a string, so an absent field fails the condition. */
export function matchesFilter(
  conditions: EventFilterCondition[],
  payload: Record<string, unknown>,
): boolean {
  return conditions.every((c) => {
    const value = readPath(payload, c.field);
    if (value === undefined || value === null) return false;
    return String(value) === c.equals;
  });
}

function readPath(obj: Record<string, unknown>, path: string): unknown {
  let current: unknown = obj;
  for (const key of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

import { Cron } from "croner";
import { withoutSessionActor } from "../access/session-actor.js";
import type { TriggerProvider } from "./trigger-provider.js";
import type { EventBusTrigger, EventFilterCondition, Routine } from "./types.js";
import type { RoutinesRepository } from "../db/repositories/routines.js";
import type { Event, Events } from "../events/events.js";
import { createLogger } from "../logger.js";

const log = createLogger("event-bus-trigger");

interface Registration {
  routine: Routine;
  fire: (payload: Record<string, unknown>) => Promise<void>;
  /** Ends a `once` wait with a deadline when no event came by then. */
  deadline?: Cron;
}

/** The deadline a `once` wait from `defer` carries in its args, and what it waits for. */
function deadlineOf(routine: Routine): { at: Date; waitingFor: string | null } | null {
  const args = routine.args as Record<string, unknown> | null;
  if (!args || typeof args !== "object" || typeof args.deadline !== "string") return null;
  const at = new Date(args.deadline);
  if (Number.isNaN(at.getTime())) return null;
  return {
    at,
    waitingFor: typeof args.waitingFor === "string" ? args.waitingFor : null,
  };
}

/**
 * Fires routines whose `event-bus` trigger matches a published event. Listens
 * to each topic some active routine names, best effort: a routine never fires
 * twice for one event, and misses events published while Rome restarts.
 *
 * A matching routine's action is fired without awaiting completion: a slow
 * downstream action must not stall the publisher's `events.publish` RPC. The
 * RoutineEngine persists each run and owns retry, so durability lives there.
 *
 * A `once` routine fires on its first match and is then disabled. It drops
 * its registration synchronously before firing, so a second matching event
 * can't fire it again. One with a deadline in its args fires at the deadline
 * when no event matched by then, with a payload that says so; a deadline
 * that passed while Rome was down fires when it activates.
 */
export class EventBusTriggerProvider implements TriggerProvider {
  readonly type = "event-bus";
  private registrations = new Map<string, Registration>();
  /** One listener per topic some registered routine names. */
  private listening = new Map<string, () => void>();

  constructor(
    private events: Pick<Events, "listen">,
    private routinesRepo: Pick<RoutinesRepository, "update">,
  ) {}

  async activate(
    routine: Routine,
    fire: (payload: Record<string, unknown>) => Promise<void>,
  ): Promise<void> {
    this.deactivate(routine.id);
    const trigger = routine.trigger as EventBusTrigger;
    this.ensureListening(trigger.eventName);
    const registration: Registration = { routine, fire };
    this.registrations.set(routine.id, registration);
    const deadline = trigger.once ? deadlineOf(routine) : null;
    if (deadline) {
      const payload = {
        deadlinePassed: true,
        ...(deadline.waitingFor ? { waitingFor: deadline.waitingFor } : {}),
        deadline: deadline.at.toISOString(),
      };
      if (deadline.at.getTime() <= Date.now()) {
        this.fireOnce(routine.id, payload);
      } else {
        // Like a schedule's timer, the deadline's fire acts for no session.
        registration.deadline = withoutSessionActor(
          () =>
            new Cron(deadline.at, { maxRuns: 1 }, () => {
              this.fireOnce(routine.id, payload);
            }),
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

  deactivate(routineId: string): void {
    const registration = this.registrations.get(routineId);
    registration?.deadline?.stop();
    this.registrations.delete(routineId);
    if (registration)
      this.dropListenerIfUnused((registration.routine.trigger as EventBusTrigger).eventName);
  }

  isActive(routineId: string): boolean {
    return this.registrations.has(routineId);
  }

  stop(): void {
    for (const registration of this.registrations.values()) registration.deadline?.stop();
    this.registrations.clear();
    for (const stop of this.listening.values()) stop();
    this.listening.clear();
  }

  private ensureListening(topic: string): void {
    if (this.listening.has(topic)) return;
    this.listening.set(
      topic,
      this.events.listen(topic, (event) => this.onEvent(event)),
    );
  }

  private dropListenerIfUnused(topic: string): void {
    for (const { routine } of this.registrations.values()) {
      if ((routine.trigger as EventBusTrigger).eventName === topic) return;
    }
    this.listening.get(topic)?.();
    this.listening.delete(topic);
  }

  private onEvent(event: Event): void {
    for (const { routine, fire } of this.registrations.values()) {
      const trigger = routine.trigger as EventBusTrigger;
      if (trigger.eventName !== event.topic) continue;
      if (trigger.sourcePattern && !matchesSource(trigger.sourcePattern, event.publisher)) {
        continue;
      }
      if (trigger.filter && !matchesFilter(trigger.filter, event.data)) {
        continue;
      }
      if (trigger.once) {
        this.fireOnce(routine.id, event.data);
        continue;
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

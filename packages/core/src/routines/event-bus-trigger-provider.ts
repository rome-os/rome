import { Cron } from "croner";
import { withoutSessionActor } from "../access/session-actor.js";
import type { TriggerProvider } from "./trigger-provider.js";
import type { EventBusTrigger, EventFilterCondition, Routine } from "./types.js";
import type { RoutinesRepository } from "../db/repositories/routines.js";
import type { BusEvent, EventBus } from "../events/event-bus.js";
import {
  COMPUTER_CONSENT_EVENT,
  type ConsentWatchParams,
  validateConsentWatch,
} from "../agent/index.js";
import type { ComputerConsentWatcher, ConsentWatch } from "../events/computer-consent.js";
import { createLogger } from "../logger.js";

const log = createLogger("event-bus-trigger");

interface Registration {
  routine: Routine;
  fire: (payload: Record<string, unknown>) => Promise<void>;
  /** Ends a `once` wait with a deadline when no event came by then. */
  deadline?: Cron;
  consent?: ConsentWatch;
  consentParams?: ConsentWatchParams;
}

type ObserveConsent = (
  routine: Routine,
  watch: ConsentWatchParams,
  payload: Record<string, unknown> | undefined,
  isActive: () => boolean,
) => Promise<void>;

/** The deadline a `once` wait from `defer` carries in its args, and what it waits for. */
function deadlineOf(routine: Routine): { at: Date; waitingFor: string | null } | null {
  const args = routine.args as Record<string, unknown> | null;
  if (!args || typeof args !== "object" || typeof args.deadline !== "string") return null;
  const at = new Date(args.deadline);
  if (Number.isNaN(at.getTime())) return null;
  return { at, waitingFor: typeof args.waitingFor === "string" ? args.waitingFor : null };
}

/**
 * Fires routines whose `event-bus` trigger matches a published {@link BusEvent}.
 * Subscribes to the bus once (on first activate) and routes each event to the
 * registered routines — the bus itself does no matching.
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
  private unsubscribe: (() => void) | null = null;

  constructor(
    private bus: EventBus,
    private routinesRepo: Pick<RoutinesRepository, "update">,
    private consentWatcher?: ComputerConsentWatcher,
    private observeConsent?: ObserveConsent,
    private ownsConsentWait?: (routine: Routine, watch: ConsentWatchParams) => boolean,
  ) {}

  async activate(
    routine: Routine,
    fire: (payload: Record<string, unknown>) => Promise<void>,
  ): Promise<void> {
    this.deactivate(routine.id);
    const trigger = routine.trigger as EventBusTrigger;
    const validated = validateConsentWatch(trigger, routine.args, { allowExpired: true });
    if ("error" in validated) {
      log.warn("invalid consent watch", { routineId: routine.id, error: validated.error });
      return;
    }
    this.ensureSubscribed();
    const { watch } = validated;
    const registration: Registration = { routine, fire };
    this.registrations.set(routine.id, registration);
    if (
      watch &&
      (!watch.scopeId || (this.ownsConsentWait && !this.ownsConsentWait(routine, watch)))
    ) {
      this.fireOnce(routine.id, {
        status: "not_found",
        deviceId: watch.deviceId,
        requestId: watch.requestId,
        scopeId: watch.scopeId,
        reason: "This request has ended. Request access again in this chat.",
      });
      return;
    }
    registration.consentParams = watch;
    const deadline = trigger.once ? deadlineOf(routine) : null;
    if (deadline) {
      const payload = {
        deadlinePassed: true,
        ...(deadline.waitingFor ? { waitingFor: deadline.waitingFor } : {}),
        deadline: deadline.at.toISOString(),
      };
      if (deadline.at.getTime() <= Date.now()) {
        this.fireOnce(routine.id, payload);
        return;
      }
      // Like a schedule's timer, the deadline's fire acts for no session.
      registration.deadline = withoutSessionActor(
        () =>
          new Cron(deadline.at, { maxRuns: 1 }, () => {
            this.fireOnce(routine.id, payload);
          }),
      );
    }
    if (watch) {
      registration.consent = withoutSessionActor(() =>
        this.consentWatcher?.watch(
          watch,
          (payload) => this.fireOnce(routine.id, payload),
          () => this.ownsConsentWait?.(routine, watch) ?? true,
        ),
      );
      this.notifyConsent(registration);
    }
    log.info("event-bus trigger activated", {
      routineId: routine.id,
      name: routine.name,
      eventName: trigger.eventName,
      ...(trigger.once ? { once: true } : {}),
    });
  }

  private notifyConsent(registration: Registration, payload?: Record<string, unknown>): void {
    const { routine, consentParams } = registration;
    if (!consentParams || !this.observeConsent) return;
    const observe = this.observeConsent;
    const isActive = () => this.registrations.get(routine.id) === registration;
    withoutSessionActor(() =>
      setImmediate(() => {
        // A wait can settle before this callback, but its activation still supersedes older waits.
        void (async () => {
          await observe(routine, consentParams, payload, isActive);
        })().catch((error: unknown) => {
          log.warn("could not update computer access card", {
            routineId: routine.id,
            error: String(error),
          });
        });
      }),
    );
  }

  deactivate(routineId: string): void {
    const registration = this.registrations.get(routineId);
    registration?.deadline?.stop();
    registration?.consent?.stop();
    this.registrations.delete(routineId);
  }

  isActive(routineId: string): boolean {
    return this.registrations.has(routineId);
  }

  stop(): void {
    for (const id of this.registrations.keys()) this.deactivate(id);
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private ensureSubscribed(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.bus.subscribe((event) => this.onEvent(event));
  }

  private onEvent(event: BusEvent): void {
    if (event.name === COMPUTER_CONSENT_EVENT) return;
    for (const { routine, fire, consent } of this.registrations.values()) {
      const trigger = routine.trigger as EventBusTrigger;
      if (consent || trigger.eventName !== event.name) continue;
      if (trigger.sourcePattern && !matchesSource(trigger.sourcePattern, event.source)) {
        continue;
      }
      if (trigger.filter && !matchesFilter(trigger.filter, event.payload)) {
        continue;
      }
      if (trigger.once) {
        this.fireOnce(routine.id, event.payload);
        continue;
      }
      // Fire-and-forget: the engine records the run and retries on failure.
      void fire(event.payload).catch((err) => {
        log.error("event-bus routine fire failed", {
          routineId: routine.id,
          name: routine.name,
          eventName: event.name,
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
      try {
        await this.routinesRepo.update(routine.id, { enabled: false });
        // The card observer runs after dispatch starts, even while the action is still running.
        return fire(payload);
      } finally {
        this.notifyConsent(registration, payload);
      }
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

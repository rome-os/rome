// How a routine gets the events of a service: it listens to their source, and the
// connection layer has the service send them meanwhile. Routines import nothing of
// connections, so the wiring hands `ServiceEvents` in.

import type { Event } from "../events/events.js";
import type { EventBusTrigger, EventFilterCondition, Trigger } from "./types.js";

/** Where a service's event happens. */
export interface EventSource {
  service: string;
  event: string;
  args: Record<string, unknown>;
  /** May be left out while the service has one account. */
  account?: string;
}

/** Listens until the function it returns is called. It returns at once, and the first
 *  status comes later, also for a source that cannot be had. */
export type Listen = (
  source: EventSource,
  on: {
    event?(event: Event): void;
    status(status: { state: "working" } | { state: "broken"; reason: string }): void;
  },
) => () => void;

export interface ServiceEvents {
  listen: Listen;
  /** The event that a trigger asks for, by its source or, in the older form, by its name
   *  and filter. `source` is absent for an event that no service of Rome's has, and for one
   *  that does not say where, with `lacks` then saying what is missing. `filter` holds the
   *  conditions that the source does not hold to by itself. */
  meant(
    asked: Partial<Pick<EventBusTrigger, "service" | "event" | "args" | "eventName" | "filter">>,
  ):
    | {
        eventName: string;
        source?: Omit<EventSource, "account">;
        filter?: EventFilterCondition[];
        lacks?: string;
      }
    | { error: string };
}

/** The source of a trigger that has one. */
export function sourceOf(trigger: Trigger): EventSource | undefined {
  if (trigger.type !== "event-bus") return undefined;
  const { service, event, args, account } = trigger;
  if (service === undefined || event === undefined) return undefined;
  return { service, event, args: args ?? {}, ...(account === undefined ? {} : { account }) };
}

/** Runs `save` once the events that `trigger` waits for reach Rome, or answers why they
 *  cannot. It listens until `save` has ended, so that the service is asked once when what
 *  is saved listens too. */
export async function onceHeard<T>(
  listen: Listen | undefined,
  trigger: Trigger | undefined,
  save: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  const source = trigger && sourceOf(trigger);
  if (!source || !listen) return { ok: true, value: await save() };
  let stop = () => {};
  try {
    const status = await new Promise<Parameters<Parameters<Listen>[1]["status"]>[0]>((status) => {
      stop = listen(source, { status });
    });
    if (status.state === "broken") return { ok: false, error: status.reason };
    return { ok: true, value: await save() };
  } finally {
    stop();
  }
}

/** Gives each stored routine in the older form the source that it means. Answers the names
 *  of the events that routines still wait for by name while they are on. Call it before the
 *  routine engine starts. */
export async function nameStoredSources<
  Row extends { id: string; enabled: boolean | null; trigger: unknown },
>(
  routines: {
    findAll(): Promise<Row[]>;
    update(id: string, data: { trigger: Trigger }): Promise<unknown>;
  },
  meant: ServiceEvents["meant"],
): Promise<{ named: number; byName: string[] }> {
  let named = 0;
  const byName = new Set<string>();
  for (const { id, enabled, trigger: stored } of await routines.findAll()) {
    const trigger = stored as Trigger;
    if (trigger.type !== "event-bus" || sourceOf(trigger)) continue;
    const event = meant(trigger);
    if ("source" in event && event.source) {
      await routines.update(id, { trigger: { ...trigger, ...event.source } });
      named += 1;
    } else if (enabled) byName.add(trigger.eventName.trim());
  }
  return { named, byName: [...byName] };
}

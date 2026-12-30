// Which event of a service a routine or an event wait means: it names a source, or, in the
// older form, the event's topic and a filter on its data. Every other event is no service's
// of the catalog, such as an app's own, and is known by its topic alone.

import type { EventFilterCondition } from "@rome-os/app-runtime";
import { validateActionArgs } from "../../apps/actions/validate-action-args.js";
import { EVERY_EVENT, type HeldConnections, type Source } from "./connections.js";

export interface EventAsked {
  service?: string;
  event?: string;
  args?: Record<string, unknown>;
  eventName?: string;
  filter?: readonly EventFilterCondition[];
}

export type EventMeant =
  | {
      /** What the event is published as. */
      eventName: string;
      /** Absent for an event known by its topic alone. */
      source?: Omit<Source, "account">;
      /** With a source: the conditions that it does not hold to by itself. */
      filter?: EventFilterCondition[];
      /** Why an event of the catalog has no source: nothing says where it is to happen. */
      lacks?: string;
    }
  | { error: string };

export function eventMeant(
  held: Pick<HeldConnections, "services">,
  { service, event, args, eventName, filter = [] }: EventAsked,
): EventMeant {
  const named = eventName?.trim();
  const services = held.services();
  /** The conditions that the service does not already hold an event of `args` to. */
  const besides = (id: string, given: Record<string, unknown>) => {
    const isOf = services.find((each) => each.id === id)?.isOf;
    return filter.filter((each) => !isOf?.(dataWith([each]), given));
  };
  if (service !== undefined || event !== undefined || args !== undefined) {
    if (!service || !event)
      return { error: "An event of a service is named by its service and its event together." };
    const topic = topicOf(service, event);
    if (named && named !== topic)
      return {
        error: `eventName "${named}" is another event than "${event}" of ${service}. Leave eventName out.`,
      };
    const given = args ?? {};
    return {
      eventName: topic,
      source: { service, event, args: given },
      filter: besides(service, given),
    };
  }
  if (!named)
    return {
      error:
        "Name the event: service, event and args from a result of system:search_event_catalog, or the eventName of any other event.",
    };
  for (const { id, events, isOf } of services) {
    const type = events.find(({ name }) => name !== EVERY_EVENT && topicOf(id, name) === named);
    if (!type) continue;
    const fits = (given: Record<string, unknown>) =>
      validateActionArgs(named, given, type.inputSchema) === null;
    const source = { service: id, event: type.name };
    if (fits({})) return { eventName: named, source: { ...source, args: {} }, filter: [...filter] };
    // A condition names the target when data that meets the filter is of that target. No
    // event takes more than one argument.
    const targets = Object.keys(type.inputSchema.properties ?? {});
    for (const target of targets)
      for (const { equals } of filter) {
        const given = { [target]: equals };
        if (!fits(given) || !isOf?.(dataWith(filter), given)) continue;
        return {
          eventName: named,
          source: { ...source, args: given },
          filter: besides(id, given),
        };
      }
    return {
      eventName: named,
      lacks: `${named} does not say where. Wait for it with service "${id}", event "${type.name}" and, in args, ${targets.join(" or ")}.`,
    };
  }
  return { eventName: named };
}

const topicOf = (service: string, event: string) => `provider:event:${service}.${event}`;

/** Data in which each of `conditions` holds, and nothing else is said. */
function dataWith(conditions: readonly EventFilterCondition[]): Record<string, unknown> {
  const data: Record<string, unknown> = Object.create(null);
  for (const { field, equals } of conditions) {
    const path = field.split(".");
    const last = path.pop() as string;
    let at: Record<string, unknown> | undefined = data;
    for (const key of path) {
      const next: unknown = (at[key] ??= Object.create(null));
      at = typeof next === "object" ? (next as Record<string, unknown>) : undefined;
      if (!at) break;
    }
    if (at) at[last] = equals;
  }
  return data;
}

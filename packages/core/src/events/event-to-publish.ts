import type { EventToPublish, LegacyEventToPublish } from "@rome-os/app-runtime";

/** The event in its current shape, whichever shape it was published in. */
export function eventToPublish(event: EventToPublish | LegacyEventToPublish): EventToPublish {
  if ("topic" in event) return event;
  const { name, source, payload, ...rest } = event;
  return { ...rest, topic: name, publisher: source, ...(payload ? { data: payload } : {}) };
}

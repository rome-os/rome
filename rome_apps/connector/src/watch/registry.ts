// Every source whose events a `defer` can wait on through this app, one adapter
// each. The actions and the shared code find a source here and never name one.
// Adding a source is a new adapter folder, one line below, and its events under
// `eventSources` in app.yaml, which registry.test.ts checks.

import { calendarAdapter } from "./adapters/googlecalendar/index.js";
import { linearAdapter } from "./adapters/linear/index.js";
import { stripeAdapter } from "./adapters/stripe/index.js";
import type { WaitAdapter } from "./types.js";

export const EVENT_ADAPTERS: readonly WaitAdapter[] = [
  calendarAdapter,
  linearAdapter,
  stripeAdapter,
];

/** The adapter that delivers a bus event, for a `defer` waiting on it. */
export const adapterForEvent = (eventName: string) =>
  EVENT_ADAPTERS.find((a) => a.events.includes(eventName));

/** Every bus event the adapters deliver. */
export const deliveredEvents = () => EVENT_ADAPTERS.flatMap((a) => a.events);

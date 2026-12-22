// Every source whose events a `defer` can wait on through this app, one adapter
// each. The actions and the shared code find a source here and never name one.
// Adding a source is a new adapter folder, one line below, and its events under
// `eventSources` in app.yaml, which registry.test.ts checks.

import { githubAdapter } from "./adapters/github/index.js";
import { calendarAdapter } from "./adapters/googlecalendar/index.js";
import { linearAdapter } from "./adapters/linear/index.js";
import { stripeAdapter } from "./adapters/stripe/index.js";
import type { WaitAdapter } from "./types.js";

export const EVENT_ADAPTERS: readonly WaitAdapter[] = [
  githubAdapter,
  calendarAdapter,
  linearAdapter,
  stripeAdapter,
];

/** Sources with no adapter any more, whose follows from before still end with a notice. */
const REMOVED_SOURCES = [{ source: "notion", label: "Notion" }];

/** None of them can be followed any more: Following ends the follows of each with a notice. */
export const retiredSources = () => [
  ...EVENT_ADAPTERS.map(({ source, label }) => ({ source, label })),
  ...REMOVED_SOURCES,
];

/** Whether a bus event matches a pattern: an exact name, or a prefix ending in `*`. */
const matches = (pattern: string, eventName: string) =>
  pattern.endsWith("*") ? eventName.startsWith(pattern.slice(0, -1)) : pattern === eventName;

/** The adapter that delivers a bus event, for a `defer` waiting on it. */
export const adapterForEvent = (eventName: string) =>
  EVENT_ADAPTERS.find((a) => a.events.some((pattern) => matches(pattern, eventName)));

/** Every bus event the adapters deliver, as their patterns name them. */
export const deliveredEvents = () => EVENT_ADAPTERS.flatMap((a) => a.events);

// Every source this app can watch, one adapter each. The actions and the
// shared code find a source here and never name one. Adding a source is a new
// adapter folder, one line below, and its events under `eventSources` in
// app.yaml, which registry.test.ts checks.

import { githubAdapter } from "./adapters/github/index.js";
import { createGoogleAdapter } from "./adapters/google/index.js";
import { calendarAdapter } from "./adapters/googlecalendar/index.js";
import { linearAdapter } from "./adapters/linear/index.js";
import { createMicrosoftAdapter } from "./adapters/microsoft/index.js";
import { notionAdapter } from "./adapters/notion/index.js";
import { stripeAdapter } from "./adapters/stripe/index.js";
import type { WatchAdapter, WaitAdapter } from "./types.js";

const composio = [calendarAdapter, linearAdapter, notionAdapter, stripeAdapter];
const followed = [createGoogleAdapter(), createMicrosoftAdapter()];
// Following ends old follows with a notice. These sources still deliver raw events to defer.
const retired: readonly WaitAdapter[] = [githubAdapter, ...composio];

export const ADAPTERS: readonly WatchAdapter[] = [...composio, ...followed];
export const EVENT_ADAPTERS: readonly WaitAdapter[] = [...retired, ...followed];

export const adapterOf = (source: string) => EVENT_ADAPTERS.find((a) => a.source === source);
export const isRetired = (source: string) => retired.some((a) => a.source === source);
export const followedAdapters = () => [...followed];
export const followedAdapterOf = (source: string) => followed.find((a) => a.source === source);
export const retiredSources = () =>
  retired.map((a) => ({ source: a.source, label: a.catalog.label }));

/** Whether a bus event matches a pattern: an exact name, or a prefix ending in `*`. */
const matches = (pattern: string, eventName: string) =>
  pattern.endsWith("*") ? eventName.startsWith(pattern.slice(0, -1)) : pattern === eventName;

/** The adapter that delivers a bus event, for a `defer` waiting on it. */
export const adapterForEvent = (eventName: string) =>
  EVENT_ADAPTERS.find((a) => a.events.some((pattern) => matches(pattern, eventName)));

/** Every bus event the adapters deliver, as their patterns name them. */
export const deliveredEvents = () => EVENT_ADAPTERS.flatMap((a) => a.events);

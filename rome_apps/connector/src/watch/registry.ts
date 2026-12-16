// Every source this app can watch, one adapter each. The actions and the
// shared code find a source here and never name one. Adding a source is a new
// adapter folder, one line below, and its events under `eventSources` in
// app.yaml, which registry.test.ts checks.

import { createGithubAdapter } from "./adapters/github/index.js";
import { createGoogleAdapter } from "./adapters/google/index.js";
import { calendarAdapter } from "./adapters/googlecalendar/index.js";
import { linearAdapter } from "./adapters/linear/index.js";
import { createMicrosoftAdapter } from "./adapters/microsoft/index.js";
import { notionAdapter } from "./adapters/notion/index.js";
import { stripeAdapter } from "./adapters/stripe/index.js";
import type { WatchAdapter } from "./types.js";

const githubAdapter = createGithubAdapter();

export const ADAPTERS: readonly WatchAdapter[] = [
  githubAdapter,
  calendarAdapter,
  linearAdapter,
  notionAdapter,
  stripeAdapter,
  createGoogleAdapter(),
  createMicrosoftAdapter(),
];

/**
 * Sources no one may follow any more, though their adapters stay: a `defer`
 * still waits on their events (`adapterForEvent`). Following lists the
 * others, and ends the follows these had once, with a notice. Taking one off
 * this list lets it be followed again; its old follows do not come back.
 */
const RETIRED: ReadonlySet<WatchAdapter> = new Set([
  githubAdapter,
  calendarAdapter,
  linearAdapter,
  notionAdapter,
  stripeAdapter,
]);

export const adapterOf = (source: string) => ADAPTERS.find((a) => a.source === source);

/** Whether no one may follow `source` any more. */
export const isRetired = (source: string) => {
  const adapter = adapterOf(source);
  return adapter !== undefined && RETIRED.has(adapter);
};

/** The adapters whose sources may be followed. */
export const followedAdapters = () => ADAPTERS.filter((a) => !RETIRED.has(a));

/** The adapter of a source that may be followed, or undefined. */
export const followedAdapterOf = (source: string) =>
  isRetired(source) ? undefined : adapterOf(source);

/** The retired sources, each with its name as people read it. */
export const retiredSources = () =>
  ADAPTERS.filter((a) => RETIRED.has(a)).map((a) => ({
    source: a.source,
    label: a.catalog.label,
  }));

/** Whether a bus event matches a pattern: an exact name, or a prefix ending in `*`. */
const matches = (pattern: string, eventName: string) =>
  pattern.endsWith("*") ? eventName.startsWith(pattern.slice(0, -1)) : pattern === eventName;

/** The adapter that delivers a bus event, for a `defer` waiting on it. */
export const adapterForEvent = (eventName: string) =>
  ADAPTERS.find((a) => a.events.some((pattern) => matches(pattern, eventName)));

/** Every bus event the adapters deliver, as their patterns name them. */
export const deliveredEvents = () => ADAPTERS.flatMap((a) => a.events);

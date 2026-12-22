// The shapes a wait's subscription is built from: what an adapter may use, and
// the adapter each source implements. The actions and the shared code reach a
// source only through its adapter, found in the registry, and never name one.

import type { AppActionRuntimeDeps } from "@rome-os/app-runtime";

/** A Composio trigger a wait needs, with the config this app arms it with. */
export interface ComposioTriggerSpec {
  toolkit: string;
  slug: string;
  config: Record<string, unknown>;
  /** Config keys that narrow the trigger, which an armed one must leave unset to count. */
  unscoped?: string[];
}

/** A Composio service as its errors name it. */
export interface ComposioToolkit {
  toolkit: string;
  label: string;
}

/** What a subscription check or subscribe answers, or why it could not. */
export type EnsureOutcome = { ok: true; subscription: string } | { ok: false; error: string };

/** The Composio capabilities every Composio adapter shares. */
export interface ComposioEnv {
  /** Composio's connected accounts, as this app's `GET /connectors` lists them. */
  accounts(): Promise<{ toolkit: string; status: string }[]>;
  /** Checks, or arms, the triggers for the connected account. */
  ensureTriggers(
    service: ComposioToolkit,
    specs: readonly ComposioTriggerSpec[],
    dryRun: boolean,
  ): Promise<EnsureOutcome>;
}

/** What every adapter may use: this app's runtime and Composio. It names no service. */
export interface WatchEnv {
  app: AppActionRuntimeDeps;
  composio: ComposioEnv;
}

/** One source's events, and how a wait on one of them subscribes. */
export interface WaitAdapter {
  source: string;
  label: string;
  /** The bus events this adapter delivers: exact names, or a prefix ending in `*`. */
  events: readonly string[];
  /** Checks, or creates, the subscription a `defer` on one of its events needs. */
  ensureEvent(
    env: WatchEnv,
    input: { eventName: string; filter: { field: string; equals: string }[]; dryRun: boolean },
  ): Promise<EnsureOutcome>;
}

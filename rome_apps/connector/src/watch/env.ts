// The live WatchEnv: this app's runtime, its relay mailbox, and Composio
// through core. Every adapter reaches the outside through it, so tests pass a
// fake one and need no service.

import type { AppActionRuntimeDeps } from "@rome-os/app-runtime";
import { Composio } from "../api/composio.js";
import { resolveRelayDepositUrl, resolveRelayEndpointUrl } from "../api/relay-webhook.js";
import { ensureComposioDepositSecret, subscribeTriggerFeed } from "../shared.js";
import { armsWatch } from "./shared/composio.js";
import type { ComposioEnv, WatchEnv } from "./types.js";

function composioEnv(deps: AppActionRuntimeDeps): ComposioEnv {
  const composio = new Composio(deps.appContext);
  return {
    accounts: async () => {
      const listed = await composio.accounts();
      if (!listed.ready) return [];
      return listed.accounts.map((account) => ({
        toolkit: account.toolkit.toLowerCase(),
        status: account.status.toUpperCase(),
      }));
    },
    // A check answers `active` only when every trigger is armed; arming
    // answers `created` when it armed any.
    async ensureTriggers(service, specs, dryRun) {
      // Only a list that was read says an account is missing; an unlinked
      // Rome or a gateway failure says why instead.
      let listed;
      try {
        listed = await composio.accounts();
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      if (!listed.ready) return { ok: false, error: listed.reason };
      const connected = listed.accounts.some(
        (a) => a.toolkit.toLowerCase() === service.toolkit && a.status.toUpperCase() === "ACTIVE",
      );
      if (!connected) return { ok: false, error: `No ${service.label} account is connected.` };
      if (!(await resolveRelayDepositUrl(deps.appContext.repositories.settings))) {
        return {
          ok: false,
          error: `This Rome has no relay mailbox, so ${service.label} events cannot reach it.`,
        };
      }
      let active;
      try {
        active = await composio.triggers();
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      const missing = specs.filter((spec) => !active.some((trigger) => armsWatch(trigger, spec)));
      if (dryRun) return { ok: true, subscription: missing.length === 0 ? "active" : "inactive" };
      // Give the mailbox and secret again on every arming, so a changed
      // mailbox or a lost secret is repaired even when every trigger exists.
      const depositUrl = await resolveRelayEndpointUrl(
        deps.appContext.repositories.settings,
        "composio",
      );
      try {
        if (depositUrl)
          await composio.mailbox(depositUrl, await ensureComposioDepositSecret(deps.appContext));
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      for (const spec of missing) {
        const result = await subscribeTriggerFeed(deps.appContext, {
          slug: spec.slug,
          config: spec.config,
          expectedToolkit: service.toolkit,
        });
        if (!result.ok) return { ok: false, error: result.message };
      }
      return { ok: true, subscription: missing.length > 0 ? "created" : "existing" };
    },
  };
}

export function liveWatchEnv(deps: AppActionRuntimeDeps): WatchEnv {
  return {
    app: deps,
    relayDepositUrl: () => resolveRelayDepositUrl(deps.appContext.repositories.settings),
    relayEndpointUrl: (service) =>
      resolveRelayEndpointUrl(deps.appContext.repositories.settings, service),
    composio: composioEnv(deps),
  };
}

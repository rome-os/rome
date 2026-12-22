import type { ActiveTrigger } from "../../api/composio.js";
import { buildTopic } from "../../api/topic.js";
import type { ComposioToolkit, ComposioTriggerSpec, WaitAdapter } from "../types.js";

/**
 * Whether an active Composio trigger already delivers what a wait needs:
 * the spec's trigger, for the service's connected account, with this app's
 * config and none of the keys that would narrow it. One for another service,
 * another config, or one narrowed to a team or a page does not.
 */
export function armsWatch(trigger: ActiveTrigger, spec: ComposioTriggerSpec): boolean {
  if (trigger.triggerName.toUpperCase() !== spec.slug) return false;
  if (trigger.toolkit !== spec.toolkit) return false;
  const narrowed = (spec.unscoped ?? []).some(
    (key) =>
      trigger.triggerConfig[key] !== undefined &&
      trigger.triggerConfig[key] !== null &&
      trigger.triggerConfig[key] !== "",
  );
  if (narrowed) return false;
  return Object.entries(spec.config).every(
    ([key, value]) => JSON.stringify(trigger.triggerConfig[key]) === JSON.stringify(value),
  );
}

/** A wait arms the exact trigger it names. It needs no account profile or event summary. */
export function composioWait(
  service: ComposioToolkit,
  triggers: readonly ComposioTriggerSpec[],
): WaitAdapter {
  const byEvent = new Map(triggers.map((spec) => [buildTopic(spec.toolkit, spec.slug), spec]));
  return {
    source: service.toolkit,
    label: service.label,
    events: [...byEvent.keys()],
    async ensureEvent(env, { eventName, dryRun }) {
      const spec = byEvent.get(eventName);
      if (!spec) return { ok: false, error: `${service.label} does not deliver ${eventName}.` };
      return env.composio.ensureTriggers(service, [spec], dryRun);
    },
  };
}

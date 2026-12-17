import type { ActionRegistry } from "../apps/actions/types.js";
import type { SettingsRepository } from "../db/repositories/settings.js";
import type { LiveEventEmit } from "../lib/live-event.js";
import { agentNameSchema, applyAgentName } from "../instance/guardian-profile/index.js";

export interface AgentNameEvents {
  renamed(agentName: string): void;
  subscribe(emit: LiveEventEmit): () => void;
}

/** Registers the agent's rename action and its dashboard notifications. */
export function registerAgentNameAction(
  actions: Pick<ActionRegistry, "register">,
  deps: {
    settingsRepo: Pick<SettingsRepository, "set">;
  },
): AgentNameEvents {
  const listeners = new Set<LiveEventEmit>();
  function renamed(agentName: string) {
    for (const emit of listeners) emit("agent_name_changed", { agentName });
  }
  actions.register({
    config: {
      name: "core:set_agent_name",
      type: "system",
      description:
        "Change your own name when asked. Saves the agent name setting and the Agent Name line in IDENTITY.md together and refreshes the dashboard.",
      complexity: "simple",
      speed: "fast",
      reliability: "high",
      sideEffects: "write",
    },
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "A single-line name, up to 60 characters." },
      },
      additionalProperties: false,
    },
    execute: async (args) => {
      const parsed = agentNameSchema.safeParse(args.name);
      if (!parsed.success) return { status: "error", error: parsed.error.issues[0].message };
      const agentName = parsed.data;
      try {
        await applyAgentName(agentName, deps.settingsRepo);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return { status: "error", error: `Could not save the agent name: ${reason}` };
      }
      renamed(agentName);
      return { status: "ok", data: { agentName } };
    },
  });
  return {
    renamed,
    subscribe(emit) {
      listeners.add(emit);
      return () => {
        listeners.delete(emit);
      };
    },
  };
}

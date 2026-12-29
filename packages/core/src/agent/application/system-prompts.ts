import {
  buildPromptPrefix,
  buildSystemPrompt,
  carriesMemory,
  type PromptAgent,
  type PromptSources,
} from "../domain/system-prompt.js";
import type { WidgetDrawing } from "../domain/widget-drawing.js";
import { resolveAgentPolicy } from "../domain/agent-policy.js";

interface PromptOptions {
  contextSuffix?: string;
  widgets: WidgetDrawing;
}

/** Builds the system prompt for an agent's session. */
export interface SystemPrompts {
  build(agent: PromptAgent, options: PromptOptions): string;
  /**
   * What a session's setup holds of its prompt, from the sources as they are
   * now: the system prompt without memory or the runtime facts
   * (docs/concepts/sessions.md#setup). The caller leaves out the opener's
   * context suffix when it is living context, such as the guardian's profile.
   */
  setup(agent: PromptAgent, options: PromptOptions): string;
}

/** Reads the sources on every build, so a prompt never quotes an old file or address. */
export function createSystemPrompts(options: { sources: PromptSources }): SystemPrompts {
  const { sources } = options;
  return {
    build(agent, { contextSuffix, widgets }) {
      return buildSystemPrompt({
        prefix: buildPromptPrefix(agent, sources.material()),
        owner: agent.owner,
        memory: carriesMemory(agent) ? sources.memory() : null,
        contextSuffix,
        widgets,
        delegatesWork: resolveAgentPolicy(agent).delegatesWork,
      });
    },
    setup(agent, { contextSuffix, widgets }) {
      return buildSystemPrompt({
        prefix: buildPromptPrefix(agent, sources.material(), { setup: true }),
        owner: agent.owner,
        memory: null,
        contextSuffix,
        widgets,
        delegatesWork: resolveAgentPolicy(agent).delegatesWork,
      });
    },
  };
}

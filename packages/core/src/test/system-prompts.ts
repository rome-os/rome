import { createSystemPrompts, type SystemPrompts } from "../agent/index.js";
import { createPromptSources } from "../app-host/prompt-sources.js";

type PromptSourceOptions = Parameters<typeof createPromptSources>[0];

/** The production system prompts, reading a test's profile. */
export function createTestSystemPrompts(options: PromptSourceOptions = {}): SystemPrompts {
  return createSystemPrompts({ sources: createPromptSources(options) });
}

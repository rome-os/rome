import { createSystemPrompts, type SystemPrompts } from "../agent/index.js";
import { createPromptSources } from "../app-host/prompt-sources.js";

type PromptSourceOptions = Parameters<typeof createPromptSources>[0];

const noApps: PromptSourceOptions["apps"] = {
  listResolved: () => [],
  subscribe: () => () => {},
};

const noSkills: PromptSourceOptions["skills"] = { list: () => [] };

/** The production system prompts, reading a test's profile. No apps or skills unless given. */
export function createTestSystemPrompts(options: Partial<PromptSourceOptions> = {}): SystemPrompts {
  return createSystemPrompts({
    sources: createPromptSources({ apps: noApps, skills: noSkills, ...options }),
  });
}

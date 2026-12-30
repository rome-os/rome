import { describe, expect, it } from "@rstest/core";
import type {
  PromptAgent,
  PromptMaterial,
  PromptMemory,
  PromptSources,
} from "../domain/system-prompt.js";
import { createSystemPrompts } from "./system-prompts.js";

const agent: PromptAgent = { name: "main", owner: "core", systemPromptPrefix: "You are main." };
const plainText = { widgets: "plain_text" } as const;

function fakeSources() {
  const state = {
    charter: "First charter.",
    memoryIndex: "First memory.",
    memoryReads: 0,
  };
  const sources: PromptSources = {
    material(): PromptMaterial {
      return {
        charter: state.charter,
        identity: null,
        runtime: {
          profileDir: "/profile",
          profileMemoryDir: "/profile/memory",
          customAppAuthoringDir: "/profile/projects/apps",
          installedAppsDir: "/profile/apps/installed",
          repoAppsDir: "/repo/rome_apps",
          internalApiBaseUrl: "http://127.0.0.1:4141",
          docsDir: null,
        },
      };
    },
    memory(): PromptMemory {
      state.memoryReads += 1;
      return { index: state.memoryIndex, projects: [] };
    },
  };
  return { sources, state };
}

describe("createSystemPrompts", () => {
  it("reads the charter on every build", () => {
    const { sources, state } = fakeSources();
    const systemPrompts = createSystemPrompts({ sources });

    expect(systemPrompts.build(agent, plainText)).toContain("First charter.");
    state.charter = "Second charter.";
    expect(systemPrompts.build(agent, plainText)).toContain("Second charter.");
  });

  it("builds each agent's own prompt", () => {
    const { sources } = fakeSources();
    const systemPrompts = createSystemPrompts({ sources });

    const core = systemPrompts.build(agent, plainText);
    const other = systemPrompts.build({ ...agent, name: "envoy" }, plainText);
    const app = systemPrompts.build({ ...agent, owner: "app" }, plainText);

    expect(core).toContain("First memory.");
    expect(other).not.toContain("First memory.");
    expect(app).toBe("You are main.");
  });

  it("reads memory on every build", () => {
    const { sources, state } = fakeSources();
    const systemPrompts = createSystemPrompts({ sources });

    expect(systemPrompts.build(agent, plainText)).toContain("First memory.");
    state.memoryIndex = "Second memory.";
    expect(systemPrompts.build(agent, plainText)).toContain("Second memory.");
  });

  it("reads no memory for an agent that does not carry it", () => {
    const { sources, state } = fakeSources();
    createSystemPrompts({ sources }).build({ ...agent, name: "envoy" }, plainText);
    expect(state.memoryReads).toBe(0);
  });
});

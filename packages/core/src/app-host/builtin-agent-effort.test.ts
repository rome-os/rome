import { describe, expect, it } from "@rstest/core";
import { builtinAgentFiles } from "../test/builtin-agents.js";

describe("built-in agents", () => {
  // An omitted effort loads as the global default, high, whatever the tier says.
  it("each declare their reasoningEffort", async () => {
    const agents = await builtinAgentFiles();
    // Guard against a vacuous pass if the agent directories move.
    expect(agents.map((agent) => agent.id)).toEqual(
      expect.arrayContaining(["main", "assistant:explore", "dream:skill-review"]),
    );
    const missing = agents
      .filter((agent) => agent.config.reasoningEffort === undefined)
      .map((agent) => agent.id);
    expect(missing, "add reasoningEffort to these agents' yaml").toEqual([]);
  });
});

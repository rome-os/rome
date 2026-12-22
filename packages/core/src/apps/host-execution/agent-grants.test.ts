import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@rstest/core";
import { parse as parseYaml } from "yaml";
import { ActionRegistryImpl } from "../actions/registry.js";
import { createEmptyLegacyArtifactBindings } from "../artifact-id.js";
import { ActionConfigSchema } from "../packaging/artifact-config.js";
import { builtinAgentFiles } from "../../test/builtin-agents.js";

// Root-on-host actions must reach only the main agent. A wildcard allow-list
// (`actions: ["*"]`) is held by triage, validation and exploration agents,
// some of which read untrusted input, so these actions must be explicit (#679).
const REPO = join(dirname(fileURLToPath(import.meta.url)), "../../../../..");
const HOST_ACTIONS = ["execute-root-script", "manage-root-script"];

describe("host root action grants", () => {
  it("grants the root actions to the main agent only", async () => {
    const registry = new ActionRegistryImpl({
      legacyBindings: createEmptyLegacyArtifactBindings(),
    });
    for (const dir of HOST_ACTIONS) {
      const path = join(REPO, "rome_apps/system/src/actions", dir, "action.yaml");
      const config = ActionConfigSchema.parse(parseYaml(await readFile(path, "utf-8")));
      registry.register(
        { config, inputSchema: { type: "object" }, execute: async () => ({ status: "ok" }) },
        {
          kind: "action",
          ownerType: "app",
          ownerId: "system",
          publicName: config.name,
          aliases: [],
          sourcePath: path,
          formatVersion: 2,
        },
      );
    }

    const agents = (await builtinAgentFiles()).map(({ id, config }) => ({
      id,
      actions: (config.actions ?? []) as string[],
    }));
    // Guard against a vacuous pass if manifest directories move.
    expect(agents.map((agent) => agent.id)).toEqual(
      expect.arrayContaining(["main", "assistant:explore"]),
    );
    const holders = agents
      .filter((agent) => registry.getForAgent(agent.actions).length > 0)
      .map((agent) => agent.id);
    expect(holders).toEqual(["main"]);
    expect(
      registry
        .getForAgent(agents.find((agent) => agent.id === "main")!.actions)
        .map((action) => action.config.name)
        .sort(),
    ).toEqual(["system:execute_root_script", "system:manage_root_script"]);
  });
});

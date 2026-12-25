import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@rstest/core";
import { parse } from "yaml";
import { MAX_SKILL_BYTES } from "../lib/user-skills-carrier.js";

const here = dirname(fileURLToPath(import.meta.url));

function agent(file: string): { tools: string[]; actions: string[] } {
  return parse(readFileSync(join(here, file), "utf8"));
}

describe("dream agents", () => {
  it("limits memory analysis to Read and read-only source actions", () => {
    const memory = agent("dream.yaml");
    expect(memory.actions).toContain("dream:get_account_chats");
    expect(memory.tools).toEqual(["Read"]);
    expect(memory.actions).toEqual([
      "dream:get_webchat_conversations",
      "dream:get_mail",
      "core:pull_read",
      "dream:get_account_chats",
      "dream:get_action_logs",
      "dream:search_chats",
      "dream:list_memory_files",
      "dream:read_memory_file",
      "dream:write_memory_file",
      "dream:edit_memory_file",
      "system:read_connections",
      "core:personal_data_catalog",
      "core:personal_data_query",
    ]);
  });

  it("lets the practice agent read the instance's telemetry, and not the memory agent", () => {
    expect(agent("dream-practice.yaml").actions).toContain("system:read_telemetry");
    expect(agent("dream.yaml").actions).not.toContain("system:read_telemetry");
  });

  it("keeps Rome's account chats from the practice and checkout agents", () => {
    expect(agent("dream-practice.yaml").actions).not.toContain("dream:get_account_chats");
    expect(agent("dream-checkout-review.yaml").actions).not.toContain("dream:get_account_chats");
  });

  it("gives the agents that write skills a budget under the size that is refused", () => {
    for (const file of ["skill-review.yaml", "dream-practice.yaml"]) {
      const prompt = readFileSync(join(here, file), "utf8");
      const budget = Number(/under (\d+) KB/.exec(prompt)?.[1]);
      expect(budget * 1024).toBeLessThan(MAX_SKILL_BYTES);
      expect(prompt).toContain(`past ${MAX_SKILL_BYTES / 1024} KB`);
    }
  });

  it("gives the checkout reviewer no file-writing tool and only read actions", () => {
    const reviewer = agent("dream-checkout-review.yaml");
    expect(reviewer.tools).toEqual(["Read", "Glob", "Grep", "Bash"]);
    expect(reviewer.actions).toEqual(["dream:search_chats", "system:read_routines"]);
  });
});

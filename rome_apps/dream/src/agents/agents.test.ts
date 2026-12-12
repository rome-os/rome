import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@rstest/core";
import { parse } from "yaml";

const here = dirname(fileURLToPath(import.meta.url));

function agent(file: string): { tools: string[]; actions: string[] } {
  return parse(readFileSync(join(here, file), "utf8"));
}

// Chats on Rome's accounts and the guardian's connected services are other
// people's words and can carry a prompt injection. The tool and action lists
// are what core enforces (it ignores permissionMode), so the agent that reads
// them can only work with memory and read the services. Of its readers only
// connector:connector_proxy can also write to a service, which its prompt
// alone forbids. The agent that runs code is not given them: no reader for
// them, and no memory path. With Bash it could still reach them on disk, so that half
// rests on its inputs and prompt, not on enforcement.
describe("dream agents", () => {
  it("keeps the agent that reads Rome's account chats to file tools", () => {
    const memory = agent("dream.yaml");
    expect(memory.actions).toContain("dream:get_account_chats");
    // No builtin tool: core confines none of them, and on Codex any file tool
    // brings a full shell. It works with memory through actions that refuse any
    // path outside the memory directory.
    expect(memory.tools).toEqual([]);
    expect(memory.actions).toEqual([
      "dream:get_webchat_conversations",
      "dream:get_account_chats",
      "dream:get_action_logs",
      "dream:search_chats",
      "dream:list_memory_files",
      "dream:read_memory_file",
      "dream:write_memory_file",
      "dream:edit_memory_file",
      "system:read_connections",
      "connector:connector_watch_sources",
      "core:personal_data_catalog",
      "core:gmail_read",
      "system:fetch_channel_history",
      "connector:connector_proxy",
      "core:personal_data_query",
    ]);
  });

  it("lets the practice agent read the instance's telemetry, and not the memory agent", () => {
    expect(agent("dream-practice.yaml").actions).toContain("system:read_telemetry");
    expect(agent("dream.yaml").actions).not.toContain("system:read_telemetry");
  });

  it("never gives an agent that runs code Rome's account chats", () => {
    expect(agent("dream-practice.yaml").actions).not.toContain("dream:get_account_chats");
    expect(agent("dream-checkout-review.yaml").actions).not.toContain("dream:get_account_chats");
  });

  it("gives the checkout reviewer no file-writing tool and only read actions", () => {
    const reviewer = agent("dream-checkout-review.yaml");
    expect(reviewer.tools).toEqual(["Read", "Glob", "Grep", "Bash"]);
    expect(reviewer.actions).toEqual(["dream:search_chats", "system:read_routines"]);
  });
});

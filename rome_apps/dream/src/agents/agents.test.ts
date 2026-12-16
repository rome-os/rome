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
// people's words. The memory agent reads them and has every builtin tool, like
// the main agent that reads the same services: a service read too large for the
// model comes back as a saved file, which it opens with Read or Bash, and it can
// read GitHub with gh. The tool and action lists are what core enforces (it
// ignores permissionMode). The practice and checkout agents do not read Rome's
// account chats.
describe("dream agents", () => {
  it("gives the memory agent every builtin tool and its reading actions", () => {
    const memory = agent("dream.yaml");
    expect(memory.actions).toContain("dream:get_account_chats");
    expect(memory.tools).toEqual([
      "Read",
      "Write",
      "Edit",
      "Bash",
      "Glob",
      "Grep",
      "WebSearch",
      "WebFetch",
      "TodoWrite",
      "Task",
    ]);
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

  it("keeps Rome's account chats from the practice and checkout agents", () => {
    expect(agent("dream-practice.yaml").actions).not.toContain("dream:get_account_chats");
    expect(agent("dream-checkout-review.yaml").actions).not.toContain("dream:get_account_chats");
  });

  it("gives the checkout reviewer no file-writing tool and only read actions", () => {
    const reviewer = agent("dream-checkout-review.yaml");
    expect(reviewer.tools).toEqual(["Read", "Glob", "Grep", "Bash"]);
    expect(reviewer.actions).toEqual(["dream:search_chats", "system:read_routines"]);
  });
});

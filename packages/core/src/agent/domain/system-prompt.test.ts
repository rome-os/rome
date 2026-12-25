import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@rstest/core";
import { parse as parseYaml } from "yaml";
import {
  buildPromptPrefix,
  buildSystemPrompt,
  carriesMemory,
  PROJECT_SUMMARY_CHAR_LIMIT,
  projectSummary,
  type PromptAgent,
  type PromptMaterial,
} from "./system-prompt.js";

const agent: PromptAgent = { name: "main", owner: "core", systemPromptPrefix: "You are main." };

const material: PromptMaterial = {
  charter: "The charter.",
  identity: "The identity.",
  runtime: {
    profileDir: "/profile",
    profileMemoryDir: "/profile/memory",
    customAppAuthoringDir: "/profile/projects/apps",
    installedAppsDir: "/profile/apps/installed",
    repoAppsDir: "/repo/rome_apps",
    internalApiBaseUrl: "http://127.0.0.1:4141",
    docsDir: null,
  },
  installedApps: [{ appId: "weather", description: "Weather lookups" }],
};

describe("buildPromptPrefix", () => {
  it("gives an app's agent only its declared prompt", () => {
    const prefix = buildPromptPrefix(
      { ...agent, owner: "app", systemPromptPrefix: "  Declared.  ", actions: ["*"] },
      material,
    );
    expect(prefix).toBe("Declared.");
  });

  it("puts the asking guidance inside the block of a core agent with the `*` grant", () => {
    const prefix = buildPromptPrefix({ ...agent, actions: ["*"] }, material);
    expect(prefix.startsWith("You are main.\n\n# Asking The Guardian For Input")).toBe(true);
    expect(buildPromptPrefix(agent, material)).not.toContain("# Asking The Guardian For Input");
  });

  it("leaves the asking guidance out for an agent that delegates its work, `*` grant or not", () => {
    const prefix = buildPromptPrefix(
      { ...agent, name: "concierge", actions: ["*"], policy: { delegatesWork: true } },
      material,
    );
    expect(prefix).not.toContain("# Asking The Guardian For Input");
  });

  it("orders a core agent's sections with a divider between them", () => {
    const headings = buildPromptPrefix(agent, material)
      .split("\n\n---\n\n")
      .map((section) => section.split("\n")[0]);
    expect(headings).toEqual([
      "You are main.",
      "# Charter",
      "# Identity",
      "# Runtime Context",
      "# Command Line Tools",
      "# Installed Apps",
    ]);
  });

  it("gives runtime context only to an agent whose policy loads memory", () => {
    const prefix = buildPromptPrefix({ ...agent, name: "envoy" }, material);
    expect(prefix).not.toContain("# Runtime Context");
    expect(prefix).toContain("# Installed Apps");
  });

  it("gives an agent that delegates its work the command line tools and only where memory and the docs are", () => {
    const prefix = buildPromptPrefix(
      { ...agent, name: "concierge", policy: { loadMemory: true, delegatesWork: true } },
      { ...material, runtime: { ...material.runtime, docsDir: "/docs" } },
    );
    expect(prefix).toContain("# Command Line Tools");
    expect(prefix).toContain("run `gh` rather than answering from memory");
    expect(prefix).toContain("`device:` actions");
    expect(prefix).not.toContain("# Installed Apps");
    const runtime = prefix.split("\n\n---\n\n").find((s) => s.startsWith("# Runtime Context"));
    expect(runtime).toBe(
      [
        "# Runtime Context",
        "",
        "- Profile memory directory: `/profile/memory`",
        "- Rome's docs are in `/docs`. Search them before answering whether Rome supports something.",
      ].join("\n"),
    );
  });

  it("gives the Concierge and a task the same rule for finding a service's actions", () => {
    const rule = (prefix: string) =>
      prefix.split("\n").find((text) => text.includes("call `search_actions` with its prefix"));
    const task = rule(buildPromptPrefix(agent, material));
    expect(task).toContain("`^gmail:`");
    expect(
      rule(
        buildPromptPrefix(
          { ...agent, name: "concierge", policy: { loadMemory: true, delegatesWork: true } },
          material,
        ),
      ),
    ).toBe(task);
  });

  it("gives an agent of one app's visitors no command line tools and no other apps", () => {
    const prefix = buildPromptPrefix(
      { ...agent, name: "app-visitor", policy: { loadMemory: false, appOnly: true } },
      material,
    );
    expect(prefix).not.toContain("# Runtime Context");
    expect(prefix).not.toContain("# Command Line Tools");
    expect(prefix).not.toContain("# Installed Apps");
  });

  it("leaves a heading the identity already has", () => {
    const prefix = buildPromptPrefix(agent, { ...material, identity: "# identity\n\nMine." });
    expect(prefix).toContain("# identity\n\nMine.");
    expect(prefix).not.toContain("# Identity");
  });
});

describe("carriesMemory", () => {
  it("follows a core agent's policy", () => {
    expect(carriesMemory(agent)).toBe(true);
    expect(carriesMemory({ ...agent, name: "envoy" })).toBe(false);
    expect(carriesMemory({ ...agent, name: "envoy", policy: { loadMemory: true } })).toBe(true);
  });

  it("is never true for an app's agent", () => {
    expect(carriesMemory({ ...agent, owner: "app", policy: { loadMemory: true } })).toBe(false);
  });
});

describe("buildSystemPrompt", () => {
  const memory = {
    index: "Remember this.",
    projects: [
      { name: "alpha", location: "/projects/alpha", summary: "Alpha." },
      { name: "beta", location: null, summary: "Beta." },
    ],
  };

  it("joins memory, projects and the suffix with a blank line, in that order", () => {
    const prompt = buildSystemPrompt({
      prefix: "Fixed.",
      owner: "core",
      memory,
      contextSuffix: "Suffix.",
      widgets: "plain_text",
    });
    expect(prompt).toBe(
      [
        "Fixed.",
        "# Memory\n\nRemember this.",
        "# Projects\n\n- `alpha` (`/projects/alpha`): Alpha.\n- `beta`: Beta.",
        "Suffix.",
      ].join("\n\n"),
    );
  });

  it("adds no section for memory that has nothing in it", () => {
    const prompt = buildSystemPrompt({
      prefix: "Fixed.",
      owner: "core",
      memory: { index: null, projects: [] },
      widgets: "plain_text",
    });
    expect(prompt).toBe("Fixed.");
  });

  it("gives a core agent diagrams last, after a divider, where widgets are cards", () => {
    const prompt = buildSystemPrompt({
      prefix: "Fixed.",
      owner: "core",
      memory: null,
      contextSuffix: "Suffix.",
      widgets: "card",
    });
    expect(prompt.startsWith("Fixed.\n\nSuffix.\n\n---\n\n# Diagrams\n\n")).toBe(true);
    expect(prompt).toContain("```mermaid");
  });

  it("gives diagrams to no app's agent, no agent that delegates, and nothing that draws plain text", () => {
    const input = { prefix: "Fixed.", memory: null };
    expect(buildSystemPrompt({ ...input, owner: "app", widgets: "card" })).toBe("Fixed.");
    expect(buildSystemPrompt({ ...input, owner: "core", widgets: "plain_text" })).toBe("Fixed.");
    expect(
      buildSystemPrompt({ ...input, owner: "core", widgets: "card", delegatesWork: true }),
    ).toBe("Fixed.");
  });
});

describe("projectSummary", () => {
  it.each([
    {
      name: "wrapped prose with CRLF and heading-only blocks",
      content:
        "# Alpha\r\n\r\n## Summary\r\n\r\nA short\r\nproject introduction.\r\n\r\nPrivate implementation details.",
      expected: "A short project introduction.",
    },
    {
      name: "an exact-limit paragraph",
      content: "a".repeat(PROJECT_SUMMARY_CHAR_LIMIT),
      expected: "a".repeat(PROJECT_SUMMARY_CHAR_LIMIT),
    },
    {
      name: "an oversized prose paragraph",
      content: "a".repeat(PROJECT_SUMMARY_CHAR_LIMIT + 1),
      expected: `${"a".repeat(PROJECT_SUMMARY_CHAR_LIMIT - 1)}…`,
    },
    {
      name: "consecutive bullets without blank lines",
      content: `# Alpha\n\n${"- Release details\n".repeat(100)}\nPrivate implementation details.`,
      expected: `${Array(100)
        .fill("- Release details")
        .join(" ")
        .slice(0, PROJECT_SUMMARY_CHAR_LIMIT - 1)
        .trimEnd()}…`,
    },
    {
      name: "non-BMP characters at the truncation boundary",
      content: "🌸".repeat(PROJECT_SUMMARY_CHAR_LIMIT + 1),
      expected: `${"🌸".repeat(PROJECT_SUMMARY_CHAR_LIMIT - 1)}…`,
    },
  ])("bounds $name", ({ content, expected }) => {
    expect(projectSummary(content)).toBe(expected);
    expect(Array.from(expected).length).toBeLessThanOrEqual(PROJECT_SUMMARY_CHAR_LIMIT);
  });

  it("is null when the file has only headings", () => {
    expect(projectSummary("# Alpha\n\n## Notes")).toBeNull();
  });
});

describe("the prompts and device connections", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const definition = (name: string) =>
    parseYaml(readFileSync(resolve(here, `../../../agents/${name}.yaml`), "utf8")) as {
      systemPromptPrefix: string;
      actions?: string[];
      policy?: PromptAgent["policy"];
    };

  // How a device capability is used comes from the device's report, through
  // the device: actions, so a new capability changes no prompt.
  it("hold no device- or Health-specific text", () => {
    for (const name of ["main", "concierge"]) {
      const { systemPromptPrefix, actions, policy } = definition(name);
      const prompt = buildPromptPrefix(
        { name, owner: "core", systemPromptPrefix, actions, policy },
        { ...material, charter: "", identity: "" },
      );
      for (const word of [
        /health/i,
        /battery/i,
        /iphone/i,
        /device\.status/,
        /rome-node/,
        /live read to a task chat/,
        /reads a device live/,
      ]) {
        expect({ name, found: word.test(prompt) }).toEqual({ name, found: false });
      }
    }
  });

  it("sends every use of a device, a computer included, through the device actions", () => {
    const { systemPromptPrefix, actions, policy } = definition("main");
    const prompt = buildPromptPrefix(
      { name: "main", owner: "core", systemPromptPrefix, actions, policy },
      { ...material, charter: "", identity: "" },
    );
    expect(prompt).toContain("devices are reached through the `device:` actions");
    expect(prompt).toContain("on a computer its programs, files and app windows");
  });

  it("leaves how to work in app windows to the actions' own descriptions", () => {
    const { systemPromptPrefix, actions, policy } = definition("main");
    const prompt = buildPromptPrefix(
      { name: "main", owner: "core", systemPromptPrefix, actions, policy },
      { ...material, charter: "", identity: "" },
    );
    for (const term of ["computer.getApps", "3 minutes idle", "`stale`", "Grant access"])
      expect(prompt).not.toContain(term);
    for (const term of [
      "`stopped`",
      "Resume",
      "`busy`",
      "actionId",
      '"binding"',
      "system:use_computer",
      "request_access",
      "computer.consent.changed",
      "pending_consent",
      "requestId",
      "a later turn of this chat",
      "Window actions run only from a Rome instance",
    ])
      expect(prompt).not.toContain(term);
  });
});

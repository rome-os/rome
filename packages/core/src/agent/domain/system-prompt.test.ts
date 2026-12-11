import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@rstest/core";
import { parse as parseYaml } from "yaml";
import {
  buildPromptPrefix,
  buildSystemPrompt,
  carriesMemory,
  CUSTOM_SKILL_DESCRIPTION_CHAR_LIMIT,
  CUSTOM_SKILLS_DESCRIBED_MAX,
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
  customSkills: [],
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

  it("gives an agent that delegates its work only where memory and the docs are", () => {
    const prefix = buildPromptPrefix(
      { ...agent, name: "concierge", policy: { loadMemory: true, delegatesWork: true } },
      { ...material, runtime: { ...material.runtime, docsDir: "/docs" } },
    );
    expect(prefix).not.toContain("# Command Line Tools");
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

  describe("the custom skills", () => {
    const customSkills = [
      { name: "user-skills:weekly-report", description: "Compile the weekly\n  sales report." },
    ];
    const sectionOf = (prefix: string) =>
      prefix.split("\n\n---\n\n").find((section) => section.startsWith("# Custom Skills"));

    it("come last, each on one line with what it says to read and correct", () => {
      const prefix = buildPromptPrefix(agent, { ...material, customSkills });
      expect(prefix.split("\n\n---\n\n").at(-1)).toBe(sectionOf(prefix));
      const section = sectionOf(prefix) ?? "";
      expect(section).toContain("read it with `read_skill` and follow it");
      expect(section).toContain("correct it in its app's source, by `system:app-lifecycle`");
      expect(section.split("\n").at(-1)).toBe(
        "- `user-skills:weekly-report`: Compile the weekly sales report.",
      );
    });

    it("add no section when there are none", () => {
      expect(sectionOf(buildPromptPrefix(agent, material))).toBeUndefined();
    });

    it("stay out of a delegating agent's prompt and out of a session's setup", () => {
      const delegating = { ...agent, policy: { loadMemory: true, delegatesWork: true } };
      expect(
        sectionOf(buildPromptPrefix(delegating, { ...material, customSkills })),
      ).toBeUndefined();
      expect(
        sectionOf(buildPromptPrefix(agent, { ...material, customSkills }, { setup: true })),
      ).toBeUndefined();
    });

    it("cut a long description at the limit", () => {
      const long = [{ name: "notes:long", description: "x".repeat(500) }];
      const line = sectionOf(buildPromptPrefix(agent, { ...material, customSkills: long }))
        ?.split("\n")
        .at(-1);
      const description = line?.slice("- `notes:long`: ".length) ?? "";
      expect(Array.from(description)).toHaveLength(CUSTOM_SKILL_DESCRIPTION_CHAR_LIMIT);
      expect(description.endsWith("…")).toBe(true);
    });

    it("only name the skills past the described ones, so none is hidden", () => {
      const many = Array.from({ length: CUSTOM_SKILLS_DESCRIBED_MAX + 2 }, (_, index) => ({
        name: `user-skills:skill-${String(index).padStart(2, "0")}`,
        description: `Does thing ${index}.`,
      }));
      const lines = sectionOf(buildPromptPrefix(agent, { ...material, customSkills: many }))
        ?.split("\n")
        .filter((line) => line.startsWith("- "));
      expect(lines).toHaveLength(CUSTOM_SKILLS_DESCRIBED_MAX + 1);
      expect(lines?.at(-2)).toBe("- `user-skills:skill-39`: Does thing 39.");
      expect(lines?.at(-1)).toBe(
        "- By name only, described by `search_skills`: `user-skills:skill-40`, `user-skills:skill-41`",
      );
    });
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
  // system:read_devices and system:run_on_device, so a new capability changes no prompt.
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
        /rome-node device run <device id>/,
        /live read to a task chat/,
        /reads a device live/,
      ]) {
        expect({ name, found: word.test(prompt) }).toEqual({ name, found: false });
      }
    }
  });

  it("sends every live device read through the device actions, and keeps rome-node for computers", () => {
    const { systemPromptPrefix, actions, policy } = definition("main");
    const prompt = buildPromptPrefix(
      { name: "main", owner: "core", systemPromptPrefix, actions, policy },
      { ...material, charter: "", identity: "" },
    );
    expect(prompt).toContain(
      "goes through `system:read_devices` and `system:run_on_device`, never `rome-node`",
    );
    expect(prompt).toContain(
      "`rome-node` runs programs and reads files on the guardian's computers",
    );
  });

  it("points macOS Window Control to rome-node device describe with no approval or wait", () => {
    const { systemPromptPrefix, actions, policy } = definition("main");
    const prompt = buildPromptPrefix(
      { name: "main", owner: "core", systemPromptPrefix, actions, policy },
      { ...material, charter: "", identity: "" },
    );
    expect(prompt).toContain(
      "To operate a window on the guardian's Mac, run `rome-node device describe <mac>` first",
    );
    // The usage, refusals and permissions live in the host's describe reply.
    for (const term of ["computer.windows", "3 minutes idle", "`stale`", "Grant access"])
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

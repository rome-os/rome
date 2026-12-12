// What the model reads before the conversation. Agent model:
// docs/domains/agents.md#system-prompt.

import { resolveAgentPolicy, type AgentPolicy } from "./agent-policy.js";
import type { AgentName } from "./session.js";
import type { WidgetDrawing } from "./widget-drawing.js";

/** Per-project summary cap in Unicode code points, including the truncation marker. */
export const PROJECT_SUMMARY_CHAR_LIMIT = 160;

/** How many custom skills the fixed part describes. It only names the rest. */
export const CUSTOM_SKILLS_DESCRIBED_MAX = 40;

/** Per-skill description cap in Unicode code points, including the truncation marker. */
export const CUSTOM_SKILL_DESCRIPTION_CHAR_LIMIT = 200;

const SECTION_DIVIDER = "\n\n---\n\n";

const DIAGRAMS_SECTION = [
  "# Diagrams",
  "",
  "This chat surface renders Mermaid fenced code blocks (```mermaid) as interactive SVG diagrams. Use them to visualize architecture, workflows, state machines, and data flows when a diagram would be clearer than prose. Supported types: flowchart (graph TD/LR), sequenceDiagram, stateDiagram-v2, classDiagram, erDiagram, xychart-beta. Focus on structure (the right diagram type and clear labels) and leave styling to the host: the UI themes diagrams with Rome's own fonts and colors, so do NOT add color/font styling — no `%%{init}%%` directives, `style`/`classDef` color rules, or hard-coded fills.",
].join("\n");

/** What a system prompt reads of an agent. */
export interface PromptAgent {
  name: AgentName;
  /**
   * Core agents inherit Rome's platform prompt. App-owned agents start from
   * their declared prompt so the app author controls their base instructions.
   */
  owner: "core" | "app";
  systemPromptPrefix: string;
  actions?: readonly string[];
  policy?: Partial<AgentPolicy>;
}

/** Value object. What Rome tells a core agent about where it runs. */
export interface RuntimeFacts {
  profileDir: string;
  profileMemoryDir: string;
  customAppAuthoringDir: string;
  installedAppsDir: string;
  repoAppsDir: string;
  internalApiBaseUrl: string;
  /** Null when the docs did not ship, so the prompt never names a missing path. */
  docsDir: string | null;
  publicOrigin?: string;
  emailAddress?: string;
}

/** Value object. What a core agent's fixed part quotes from outside the agent. */
export interface PromptMaterial {
  charter: string | null;
  identity: string | null;
  runtime: RuntimeFacts;
  installedApps: readonly { appId: string; description: string }[];
  /**
   * The skills of the custom apps, the ones built on this instance, sorted by
   * name. Never a skill that shipped with Rome or came from the App Store.
   */
  customSkills: readonly { name: string; description: string }[];
}

/** Value object. What memory adds, read each time a system prompt is built. */
export interface PromptMemory {
  index: string | null;
  projects: readonly { name: string; location: string | null; summary: string }[];
}

/** Where a system prompt's material and memory come from. */
export interface PromptSources {
  material(): PromptMaterial;
  memory(): PromptMemory;
  /** The fixed part may be stale: the installed apps changed. */
  onChanged(listener: () => void): void;
}

/**
 * The fixed part of a system prompt, the same for every session of the
 * agent. With `setup`, only what a session's setup counts
 * (docs/concepts/sessions.md#setup): the agent's own instructions, the
 * charter and the identity, without the runtime facts, the installed apps
 * and the custom skills, which change with the instance rather than with the
 * agent.
 */
export function buildPromptPrefix(
  agent: PromptAgent,
  material: PromptMaterial,
  options: { setup?: boolean } = {},
): string {
  // An app agent's YAML is its complete base prompt. Rome's identity, policy,
  // tools, and app catalog are core-agent concerns and must not silently
  // constrain an app author's agent.
  if (agent.owner === "app") return agent.systemPromptPrefix.trim();

  const sections: string[] = [];

  // The asking guidance joins the agent's own block on purpose: the tool
  // description, a bottom-of-prompt mention, and a standalone top-level section
  // all proved too low-salience to reliably flip the default "ask in prose"
  // behavior; instructions in the agent's own block carry more weight.
  const ownBlock: string[] = [];
  if (agent.systemPromptPrefix) ownBlock.push(agent.systemPromptPrefix.trim());
  if ((agent.actions ?? []).includes("*")) ownBlock.push(ASKING_SECTION);
  if (ownBlock.length > 0) sections.push(ownBlock.join("\n\n"));

  if (material.charter) sections.push(`# Charter\n\n${material.charter}`);
  if (material.identity) sections.push(markdownSection("Identity", material.identity));
  const policy = resolveAgentPolicy(agent);
  if (policy.loadMemory && !options.setup) {
    sections.push(
      policy.delegatesWork
        ? delegatorRuntimeSection(material.runtime)
        : runtimeSection(material.runtime),
    );
  }

  // Every core agent that does its own work, because these executables are
  // global runtime capabilities.
  if (!policy.delegatesWork) sections.push(COMMAND_LINE_TOOLS_SECTION);

  // An agent that delegates its work reaches no app itself.
  const installedApps =
    options.setup || policy.delegatesWork ? null : installedAppsSection(material.installedApps);
  if (installedApps) sections.push(installedApps);

  // Last, so a skill saved after a task changes only the end of the fixed part.
  const customSkills =
    options.setup || policy.delegatesWork ? null : customSkillsSection(material.customSkills);
  if (customSkills) sections.push(customSkills);

  return sections.join(SECTION_DIVIDER);
}

/** An app's agent gets only what it declares, so memory is a core agent's. */
export function carriesMemory(agent: PromptAgent): boolean {
  return agent.owner === "core" && resolveAgentPolicy(agent).loadMemory;
}

export function buildSystemPrompt(input: {
  prefix: string;
  owner: PromptAgent["owner"];
  memory: PromptMemory | null;
  contextSuffix?: string;
  widgets: WidgetDrawing;
  /** An agent that hands its work to others texts, and draws no diagrams. */
  delegatesWork?: boolean;
}): string {
  const sections = [input.prefix];
  if (input.memory?.index) sections.push(markdownSection("Memory", input.memory.index));
  if (input.memory && input.memory.projects.length > 0) {
    sections.push(projectsSection(input.memory.projects));
  }
  if (input.contextSuffix) sections.push(input.contextSuffix);
  const prompt = sections.join("\n\n");

  return input.owner === "core" && input.widgets === "card" && !input.delegatesWork
    ? `${prompt}${SECTION_DIVIDER}${DIAGRAMS_SECTION}`
    : prompt;
}

/** The first paragraph, within the limit, or null when the file has none. */
export function projectSummary(markdown: string): string | null {
  const blocks = markdown
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter(Boolean);

  for (const block of blocks) {
    const paragraphLines = block
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"));
    if (paragraphLines.length === 0) continue;

    return clip(paragraphLines.join(" "), PROJECT_SUMMARY_CHAR_LIMIT);
  }

  return null;
}

/** The text, cut to `limit` Unicode code points with a closing `…` when it is longer. */
function clip(text: string, limit: number): string {
  const characters = Array.from(text);
  if (characters.length <= limit) return text;
  return `${characters
    .slice(0, limit - 1)
    .join("")
    .trimEnd()}…`;
}

// Ask only when the answer would change the direction of the work, state a short
// plan before long work, and ask through the `ask_question` card. The tool is
// registered per session where widgets show, which a fixed part cannot see, so
// the `*` action grant stands in for "should reach for the card".
const ASKING_SECTION = [
  "# Asking The Guardian For Input",
  "",
  "Ask a clarifying question only when the answer would significantly change the direction of the work. Otherwise, proceed with the approach you recommend and briefly state the assumptions you made, so the guardian can redirect you.",
  "",
  "Before you start a long-running task (many steps or several minutes of work), state your plan, then start without waiting for approval, so the guardian can correct you early. Write the plan like ASD-STE100 Simplified Technical English: a few short, direct sentences, one action each, no filler. If you already show the plan as a todo list, do not repeat it in prose.",
  "",
  "When you do need to ask, use the `ask_question` tool — never write the questions in your text reply. Keep to the few questions that matter, and offer concrete options when the likely answers are enumerable.",
].join("\n");

const COMMAND_LINE_TOOLS_SECTION = [
  "# Command Line Tools",
  "",
  "- A global `discord` CLI is available to access Discord through Rome's connected bot. When a task requires current information from this connected Discord environment—such as channel history, messages, channels, threads, members, roles, or guild configuration—or a requested Discord management operation, prefer `discord api` over memory because it is live and authoritative. Run `discord api --help` when needed.",
  '- `rome-node` runs programs and reads files on the guardian\'s computers (macOS, Linux, Windows). Run `rome-node help` and `rome-node help device run` for arguments and result handling. List authorized computers with `rome-node device`, then use `rome-node device describe <id>` to check that the target answers and to read its platform, actions and usage. Execute a program with `rome-node device run <id> exec --args \'{"command":"git","args":["status"],"cwd":"/workspace"}\'`. On macOS/Linux, read files with cat and list directories with ls. On Windows, explicitly invoke powershell.exe with Get-Content, Set-Content, or Get-ChildItem. Use an explicit shell for redirection or pipelines. Check exitCode, stderr, and truncated output. Never automatically retry an unknown outcome: a local timeout does not cancel the remote process. Never read or print device credential files.',
  "- To operate a window on the guardian's Mac, run `rome-node device describe <mac>` first: it returns how to use the `computer.*` actions.",
  "- Live device data, such as a phone's status or synced data, goes through `system:read_devices` and `system:run_on_device`, never `rome-node`: those ask the device the guardian is asking from.",
  "- When the guardian asks about their own data, such as their schedule or a device's state, read it this turn before you answer: for what their devices sync to Rome, call `core:personal_data_catalog`, then `core:personal_data_query`. When the reply's `connection` carries a `next` step, take it in the same reply. Answer only from this turn's query or live read. A connection existing, or an answer earlier in the conversation, never tells you the data is there or what it says. When one kind of data has several sources, such as the phone's calendar and a Google Calendar connected through the connector, read the phone's own source first, use another only when it cannot answer, and say which source answered. When no source is connected, show the matching connect card. When the store holds nothing, say so plainly, and that the data may have been deleted.",
].join("\n");

/**
 * The runtime context of an agent that hands its work to other chats: where
 * memory and the docs are, without what only the agent doing the work reads.
 */
function delegatorRuntimeSection(runtime: RuntimeFacts): string {
  const lines = [
    "# Runtime Context",
    "",
    `- Profile memory directory: \`${runtime.profileMemoryDir}\``,
  ];
  if (runtime.docsDir) {
    lines.push(
      `- Rome's docs are in \`${runtime.docsDir}\`. Search them before answering whether Rome supports something.`,
    );
  }
  return lines.join("\n");
}

function runtimeSection(runtime: RuntimeFacts): string {
  const lines = [
    "# Runtime Context",
    "",
    `- Active profile directory: \`${runtime.profileDir}\``,
    `- Profile memory directory: \`${runtime.profileMemoryDir}\``,
    `- Custom app authoring directory: \`${runtime.customAppAuthoringDir}\``,
    `- Installed apps directory: \`${runtime.installedAppsDir}\``,
    `- Repo seed apps directory: \`${runtime.repoAppsDir}\``,
    "",
    "Installable app model:",
    "- Load runtime apps from the active profile's installed apps directory or custom app authoring directory.",
    "- Use the active custom app authoring directory for custom app source, builds, tests, and DB work during local development.",
    "- Custom apps use `~/.rome/<profile>/projects/apps/<appId>/` as both the local authoring root and the runtime source of truth by default.",
    "- Repo-local `rome_apps/` remains the seed source for platform-shipped apps, including bootstrap and repair flows for `system`.",
    "- Do not treat repo-local `rome_apps/` as the live runtime root for custom apps.",
    "- Installable apps can contribute agents, actions, skills, hooks, web bundles, API entrypoints, and DB migrations.",
    "- When an installed app (such as `lark`) reports that no Rome-managed connection is available or returns `access_denied`, call `core:request_connection_access` so the guardian can authorize the app directly from a chat card instead of configuring permissions manually in Settings.",
    "- In Rome product context, 'store', 'app store', or 'marketplace' usually means the Rome App Store unless the guardian clearly means an external store like Apple App Store or Google Play.",
    "",
    "Agent browser:",
    "- The platform runs a persistent browser that you operate to do work on the web — researching, filling forms, placing orders, and reading or acting inside the guardian's own accounts on other services (e.g. UberEats, DoorDash, Amazon, banking). The guardian can watch what you do in real time on the [Browser](/desktop) page.",
    "- The browser profile is persistent: a site the guardian signs into once stays logged in for later turns, so you can reuse an authenticated session without signing in again. If the guardian asks you to perform a task behind an auth wall while the account is not logged in, ask the guardian if they would like to log in using the browser.",
    `- In the agent browser, visit \`${runtime.internalApiBaseUrl}\` to open the Rome dashboard, or \`${runtime.internalApiBaseUrl}/apps/<appId>\` to use a specific app.`,
  ];

  if (runtime.docsDir) {
    lines.push(
      "",
      `Rome's docs are in \`${runtime.docsDir}\`. Search them before answering whether Rome supports something.`,
    );
  }

  if (runtime.publicOrigin) {
    lines.push(
      "",
      `Your public web address is \`${runtime.publicOrigin}\`\. It's the address to share with the guardian or hand to external services (e.g. OAuth redirects, links you send out).`,
    );
  }

  if (runtime.emailAddress) {
    lines.push(
      "",
      `Your email address: \`${runtime.emailAddress}\`. `,
      `You may use this email address to sign up for any newsletters, waitlists, services, or accounts needed to complete the task. You may receive and use verification emails, links, or codes for those signups.`,
    );
  }

  return lines.join("\n");
}

/**
 * The installed-app catalog, for every core agent and not just main. It also
 * carries the connector catalog: the `connector` app's description lists the
 * connectable toolkits and their `connector:connector_proxy` API hosts, so an agent that
 * can't see this section can't pick connectors.
 */
function installedAppsSection(apps: PromptMaterial["installedApps"]): string | null {
  if (apps.length === 0) return null;
  return [
    "# Installed Apps",
    "",
    ...apps.map((app) => `- \`${app.appId}\`: ${app.description}`),
  ].join("\n");
}

/**
 * The skills kept from the guardian's own work, so an agent sees what exists
 * before it starts and never has to guess a search for it. The skills that ship
 * with Rome stay behind `search_skills`.
 */
function customSkillsSection(skills: PromptMaterial["customSkills"]): string | null {
  if (skills.length === 0) return null;
  const described = skills.slice(0, CUSTOM_SKILLS_DESCRIBED_MAX);
  const named = skills.slice(CUSTOM_SKILLS_DESCRIBED_MAX);
  const lines = [
    "# Custom Skills",
    "",
    "Know-how this Rome kept from the guardian's own work, as the skills of its custom apps. Before work that one of them covers, read it with `read_skill` and follow it. When it proved wrong or incomplete, correct it in its app's source, by `system:app-lifecycle`.",
    "",
    ...described.map(
      (skill) =>
        `- \`${skill.name}\`: ${clip(skill.description.replace(/\s+/g, " ").trim(), CUSTOM_SKILL_DESCRIPTION_CHAR_LIMIT)}`,
    ),
  ];
  if (named.length > 0) {
    lines.push(
      `- By name only, described by \`search_skills\`: ${named.map((skill) => `\`${skill.name}\``).join(", ")}`,
    );
  }
  return lines.join("\n");
}

function projectsSection(projects: PromptMemory["projects"]): string {
  const lines = projects.map((project) =>
    project.location
      ? `- \`${project.name}\` (\`${project.location}\`): ${project.summary}`
      : `- \`${project.name}\`: ${project.summary}`,
  );
  return ["# Projects", "", ...lines].join("\n");
}

function markdownSection(title: string, content: string): string {
  const headingPattern = new RegExp(`^#\\s+${title}(?:\\s|$)`, "i");
  return headingPattern.test(content) ? content : `# ${title}\n\n${content}`;
}

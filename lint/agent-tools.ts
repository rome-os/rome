import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const requireCore = createRequire(new URL("../packages/core/package.json", import.meta.url));
const { parse } = requireCore("yaml") as { parse(source: string): unknown };
const CODEX = "@openai/codex";
const SDK = "@anthropic-ai/claude-agent-sdk";
const CLI = "@anthropic-ai/claude-code";

type Manifest = { dependencies: Record<string, string> };
type Update = {
  "package-ecosystem": string;
  directories: string[];
  allow: Array<{ "dependency-name": string }>;
  groups?: Record<string, { patterns?: string[] }>;
  "versioning-strategy": string;
  schedule: { interval: string };
  "insecure-external-code-execution"?: string;
};
export type AgentToolInputs = {
  core: Manifest;
  /** The installed agent SDK's manifest, which names the Claude Code it bundles. */
  sdk: { version: string; claudeCodeVersion?: string };
  cli: Manifest;
  lock: { packages: Record<string, { version?: string; dependencies?: Record<string, string> }> };
  docker: string;
  devDocker: string;
  dependabot: { version: number; updates: Update[] };
};

export function checkAgentTools(input: AgentToolInputs): string[] {
  const findings: string[] = [];
  for (const [name, version] of [
    [CODEX, input.core.dependencies[CODEX]],
    [SDK, input.core.dependencies[SDK]],
    [CLI, input.cli.dependencies[CLI]],
  ]) {
    if (!version || !/^\d+\.\d+\.\d+$/.test(version))
      findings.push(name + " must pin a stable version");
  }
  const cliVersion = input.cli.dependencies[CLI];
  if (JSON.stringify(Object.keys(input.cli.dependencies)) !== JSON.stringify([CLI])) {
    findings.push("The image CLI manifest must contain only Claude Code");
  }
  if (input.sdk.version !== input.core.dependencies[SDK]) {
    findings.push("The installed agent SDK is not the pinned one; run pnpm install");
  } else if (input.sdk.claudeCodeVersion !== cliVersion) {
    findings.push(
      `The agent SDK bundles Claude Code ${input.sdk.claudeCodeVersion}, but the image ships ${cliVersion}`,
    );
  }
  if (
    input.lock.packages[""]?.dependencies?.[CLI] !== cliVersion ||
    input.lock.packages["node_modules/" + CLI]?.version !== cliVersion
  )
    findings.push("Claude Code's manifest and lockfile disagree");
  if (/@(?:openai\/codex|anthropic-ai\/claude-code)@/.test(input.docker + input.devDocker)) {
    findings.push("Docker must not duplicate agent tool version pins");
  }
  for (const required of [
    "npm ci --prefix /opt/rome-agent-tools --omit=dev",
    "COPY --from=agent-tools /opt/rome-agent-tools /opt/rome-agent-tools",
    "ln -sf /opt/rome-agent-tools/node_modules/.bin/claude /usr/local/bin/claude",
    "ln -sf /opt/rome/packages/core/node_modules/@openai/codex/bin/codex.js /usr/local/bin/codex",
  ]) {
    if (!input.docker.includes(required)) findings.push("Docker is missing: " + required);
  }
  for (const required of [
    "npm ci --prefix /opt/rome-agent-tools --omit=dev",
    "COPY --from=agent-tools /opt/rome-agent-tools /opt/rome-agent-tools",
    "ln -sf /opt/rome-agent-tools/node_modules/.bin/claude /usr/local/bin/claude",
    "ln -sf /workspace/packages/core/node_modules/@openai/codex/bin/codex.js /usr/local/bin/codex",
  ]) {
    if (!input.devDocker.includes(required)) findings.push("Dev Docker is missing: " + required);
  }
  if (!input.docker.includes("codex --version") || !input.docker.includes("claude --version")) {
    findings.push("Production Docker must execute both global agent commands");
  }
  // One update entry, so the SDK and the image's Claude Code move in one PR.
  const [update] = input.dependabot.updates;
  const names = (list: string[] | undefined) => JSON.stringify([...(list ?? [])].sort());
  const groups = Object.values(update?.groups ?? {});
  if (
    input.dependabot.version !== 2 ||
    input.dependabot.updates.length !== 1 ||
    update["package-ecosystem"] !== "npm" ||
    names(update.directories) !== names(["/", "/scripts/docker/agent-tools"]) ||
    names(update.allow?.map((entry) => entry["dependency-name"])) !== names([CODEX, SDK, CLI]) ||
    update["versioning-strategy"] !== "increase" ||
    update.schedule?.interval !== "daily" ||
    update["insecure-external-code-execution"] === "allow"
  ) {
    findings.push("Dependabot must define exactly the one reviewed agent tool update");
  }
  if (groups.length !== 1 || names(groups[0].patterns) !== names([SDK, CLI])) {
    findings.push("Dependabot must group the agent SDK and Claude Code into one PR");
  }
  return findings;
}

export function readAgentTools(root: string): AgentToolInputs {
  const json = (file: string) => JSON.parse(readFileSync(path.join(root, file), "utf8"));
  return {
    core: json("packages/core/package.json"),
    sdk: json("packages/core/node_modules/@anthropic-ai/claude-agent-sdk/package.json"),
    cli: json("scripts/docker/agent-tools/package.json"),
    lock: json("scripts/docker/agent-tools/package-lock.json"),
    docker: readFileSync(path.join(root, "Dockerfile"), "utf8"),
    devDocker: readFileSync(path.join(root, "infra/rome/Dockerfile"), "utf8"),
    dependabot: parse(
      readFileSync(path.join(root, ".github/dependabot.yml"), "utf8"),
    ) as AgentToolInputs["dependabot"],
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const findings = checkAgentTools(readAgentTools(fileURLToPath(new URL("..", import.meta.url))));
  for (const finding of findings) console.error(finding);
  process.exitCode = findings.length ? 1 : 0;
}

// Checks that no text an agent reads names the `rome-node` command. Agents reach
// a device through its `device:` actions, which name the device, run for the
// guardian only and tell a true outcome. It reads the strings of
// packages/core/src, of the apps and of the descriptions of a computer's tools, and
// the whole of the prompt files: agents, skills, app and action manifests, and the
// Charter. A string counts when it
// has a space, so paths and names of parts do not. Comments may name the command.

import { globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const COMMAND = /\brome-node\b/i;

const CODE = [
  "packages/core/src/**/*.ts",
  "packages/rome-node-core/src/computer-abilities.ts",
  "rome_apps/*/src/**/*.ts",
];
const PROMPTS = [
  "packages/core/CHARTER.md",
  "packages/core/agents/*.yaml",
  "packages/app-template/*/src/agents/*.yaml",
  "rome_apps/*/app.yaml",
  "rome_apps/*/src/**/action.yaml",
  "rome_apps/*/{,src/}agents/*.yaml",
  "rome_apps/*/{,src/}skills/**/*.md",
];

/** Its text is for whoever runs Rome, about Rome Node itself. */
const NODE_ITSELF = "packages/core/src/desktops/rome-node-provisioning.ts";

const isTest = (file: string) =>
  /\.test\.ts$/.test(file) || file.startsWith("packages/core/src/test/");

/** Each place under `root` where such a text names the command, one line each. */
export function checkDevicePrompts(root: string): string[] {
  const found = (patterns: string[]) =>
    globSync(patterns, { cwd: root, exclude: (name) => name === "node_modules" }).sort();
  const places = [
    ...found(CODE)
      .filter((file) => !isTest(file) && file !== NODE_ITSELF)
      .flatMap((file) => linesInStrings(file, readFileSync(join(root, file), "utf8"))),
    ...found(PROMPTS).flatMap((file) =>
      readFileSync(join(root, file), "utf8")
        .split("\n")
        .flatMap((text, index) => (COMMAND.test(text) ? [`${file}:${index + 1}`] : [])),
    ),
  ];
  return places.map(
    (place) =>
      `${place} names the rome-node command in text for an agent. Name the \`device:\` actions instead.`,
  );
}

function linesInStrings(file: string, code: string): string[] {
  if (!COMMAND.test(code)) return [];
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const lines: string[] = [];
  const visit = (node: ts.Node): void => {
    const isText =
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddleOrTemplateTail(node);
    if (isText && /\s/.test(node.text) && COMMAND.test(node.text))
      lines.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return lines;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const findings = checkDevicePrompts(join(dirname(fileURLToPath(import.meta.url)), ".."));
  for (const finding of findings) console.error(`  - ${finding}`);
  if (findings.length > 0) process.exitCode = 1;
  else console.log("device-prompts: no text for an agent names the rome-node command");
}

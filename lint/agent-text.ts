// Finds words in the text that agents read: the strings of packages/core/src, of the apps
// and of the descriptions of a computer's tools, and the whole of the prompt files, which
// are agents, skills, app and action manifests, and the Charter. A string counts when it has
// a space, so paths and names of parts do not. Comments in code do not count.

import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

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

const isTest = (file: string) =>
  /\.test\.ts$/.test(file) || file.startsWith("packages/core/src/test/");

const found = (root: string, patterns: string[]) =>
  globSync(patterns, { cwd: root, exclude: (name) => name === "node_modules" }).sort();

/** The files of code that hold text for agents, without tests. */
export const codeFiles = (root: string) => found(root, CODE).filter((file) => !isTest(file));

/** Each place under `root`, as `file:line`, where a text for an agent `has` what is looked
 *  for. Files in `except` are left out. */
export function placesInAgentText(
  root: string,
  has: (text: string) => boolean,
  except: readonly string[] = [],
): string[] {
  const read = (file: string) => readFileSync(join(root, file), "utf8");
  const looked = (file: string) => !except.includes(file);
  return [
    ...codeFiles(root)
      .filter(looked)
      .flatMap((file) => {
        const code = read(file);
        // Parsing every file is slow, and few hold what is looked for.
        if (!has(code)) return [];
        return stringsOf(file, code)
          .filter(({ text }) => /\s/.test(text) && has(text))
          .map(({ line }) => `${file}:${line}`);
      }),
    ...found(root, PROMPTS)
      .filter(looked)
      .flatMap((file) =>
        read(file)
          .split("\n")
          .flatMap((text, index) => (has(text) ? [`${file}:${index + 1}`] : [])),
      ),
  ];
}

/** Each string in `code` with its line, a template in its parts. `named` says that it is the
 *  value of a property `name`. */
export function stringsOf(
  file: string,
  code: string,
): { text: string; line: number; named: boolean }[] {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const strings: { text: string; line: number; named: boolean }[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddleOrTemplateTail(node)
    )
      strings.push({
        text: node.text,
        line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        named: ts.isPropertyAssignment(node.parent) && node.parent.name.getText(source) === "name",
      });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return strings;
}

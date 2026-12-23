// Checks that no server code asks which platform a device has. It reads the
// devices module and every file of packages/core/src that `filesWithDevices`
// finds to use a device. A name counts in code: an identifier, a regular
// expression, or a string without a space. Comments and text for people or
// agents may name a platform.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { scanImports } from "./import-rules.js";
import { type ListedPlatform, listedPlatforms } from "./rules/devices.js";

const PLATFORMS = new Set([
  "android",
  "darwin",
  "ios",
  "ipad",
  "ipados",
  "iphone",
  "linux",
  "mac",
  "macos",
  "osx",
  "win32",
  "windows",
]);

/** Each platform that code in `srcDir` names and `listed` does not allow, and
 * each listing that no longer occurs, one line each. */
export function checkDevicePlatforms(
  srcDir: string,
  tsconfigPath: string,
  listed: readonly ListedPlatform[],
): string[] {
  const findings: string[] = [];
  const unseen = new Set(listed);
  for (const file of filesWithDevices(srcDir, tsconfigPath)) {
    for (const { platform, line } of platformsIn(join(srcDir, file))) {
      const listing = listed.find((each) => each.file === file && each.platform === platform);
      if (listing) unseen.delete(listing);
      else
        findings.push(
          `${file}:${line} names the platform ${platform}. Every device is treated the same: use what the device reports, its abilities and tools. If this is about no device, rename it or move it to a file that uses none.`,
        );
    }
  }
  for (const { file, platform, ticket } of unseen)
    findings.push(
      `${file} no longer names the platform ${platform}, listed under ${ticket}. Remove it from the list.`,
    );
  return findings;
}

/** What else gives its importers a device: the API types, and a chat's folder on one. */
const SOURCES = new Set(["@rome/api-types/devices", "webchat/device-folder.ts"]);

/** It writes a chat's device folder into the prompt, and gets it from the app
 * runtime's types, which most files import for something else. */
const PROMPT = "agent/domain/prompt.ts";

function filesWithDevices(srcDir: string, tsconfigPath: string): string[] {
  const { files, imports } = scanImports(srcDir, tsconfigPath);
  const found = new Set(files.filter((file) => file.startsWith("devices/") || file === PROMPT));
  for (const imp of imports) {
    const from = imp.kind === "file" ? imp.to : imp.specifier;
    if (from.startsWith("devices/") || SOURCES.has(from)) found.add(imp.from);
  }
  return [...found]
    .filter((file) => !/\.test\.tsx?$/.test(file) && !file.startsWith("test/"))
    .sort();
}

function platformsIn(path: string): { platform: string; line: number }[] {
  const source = ts.createSourceFile(
    path,
    readFileSync(path, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const found: { platform: string; line: number }[] = [];
  const visit = (node: ts.Node): void => {
    for (const word of wordsOf(codeOf(node)))
      if (PLATFORMS.has(word))
        found.push({
          platform: word,
          line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** What a node says as code, or nothing. */
function codeOf(node: ts.Node): string {
  if (ts.isIdentifier(node) || ts.isRegularExpressionLiteral(node)) return node.text;
  const isString =
    ts.isStringLiteralLike(node) ||
    ts.isTemplateHead(node) ||
    ts.isTemplateMiddleOrTemplateTail(node);
  return isString && !/\s/.test(node.text) ? node.text : "";
}

/** `isMacOS` is `is` and `macos`, `iPhoneOnly` is `iphone` and `only`. */
function wordsOf(code: string): string[] {
  return code
    .replace(
      /[mM]acOS|[iI]Phone|[iI]Pad(OS)?|[iI]OS/g,
      (name) => name[0].toUpperCase() + name.slice(1).toLowerCase(),
    )
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const core = join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "core");
  const findings = checkDevicePlatforms(
    join(core, "src"),
    join(core, "tsconfig.json"),
    listedPlatforms,
  );
  for (const finding of findings) console.error(`  - ${finding}`);
  if (findings.length > 0) process.exitCode = 1;
  else
    console.log(
      `device-platforms: no code that uses a device names a platform, with ${listedPlatforms.length} listed`,
    );
}

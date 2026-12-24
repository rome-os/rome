import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { checkDevicePrompts } from "./device-prompts.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "device-prompts-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

describe("the rome-node command in text for agents", () => {
  it.each([
    ["packages/core/src/chat/tools.ts", 'const a = 1;\nexport const d = "Run rome-node help.";', 2],
    [
      "packages/core/src/chat/tools.ts",
      "export const d = (id: string) => `Run it.\nThen ${id} rome-node cp`;",
      2,
    ],
    [
      "packages/rome-node-core/src/computer-abilities.ts",
      'export const d = "See rome-node cp.";',
      1,
    ],
    ["packages/core/CHARTER.md", "# Files\nCopy it with `rome-node cp`.", 2],
    ["packages/core/agents/main.yaml", "name: main\nprompt: use rome-node", 2],
    ["rome_apps/coding/src/agents/coding.yaml", "prompt: use rome-node", 1],
    ["rome_apps/assistant/agents/assistant.yaml", "prompt: use rome-node", 1],
    ["rome_apps/coding/app.yaml", "description: runs rome-node", 1],
    ["rome_apps/coding/src/actions/run/action.yaml", "description: runs rome-node", 1],
    ["rome_apps/coding/src/actions/run/index.ts", 'export const d = "Run rome-node help.";', 1],
    ["rome_apps/system/src/skills/health/SKILL.md", "Run rome-node audit.", 1],
  ])("is refused in %s", (path, text, line) => {
    write(path, text);
    expect(checkDevicePrompts(root)).toEqual([expect.stringContaining(`${path}:${line} `)]);
  });

  it("is allowed in comments, names, tests, and text about Rome Node itself", () => {
    write(
      "packages/core/src/chat/tools.ts",
      '// What rome-node cp does.\nimport "./rome-node.js";\nexport const d = "Call device:exec.";',
    );
    write("packages/core/src/chat/tools.test.ts", 'export const d = "never rome-node here";');
    write(
      "packages/core/src/desktops/rome-node-provisioning.ts",
      'export const d = "Check rome-node auth status.";',
    );
    expect(checkDevicePrompts(root)).toEqual([]);
  });
});

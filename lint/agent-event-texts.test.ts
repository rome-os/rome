import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { OLDER_ACTIONS } from "../packages/core/src/apps/actions/older-actions.js";
import { checkAgentEventTexts } from "./agent-event-texts.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agent-event-texts-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

const check = () => checkAgentEventTexts(root, OLDER_ACTIONS);

describe("how agents get a service's event", () => {
  it.each([
    ["packages/core/agents/main.yaml", "prompt: |\n  First call core:github_subscribe.", 2],
    ["rome_apps/a/skills/s/SKILL.md", "Then `connector_github_unsubscribe` ends it.", 1],
    ["rome_apps/a/src/skills/s/SKILL.md", "Call gmail:subscribe first.", 1],
    ["rome_apps/a/src/skills/s/SKILL.md", "Call core:mail-subscribe first.", 1],
    ["rome_apps/a/src/actions/b/action.yaml", "description: See core:github_subscribe.", 1],
    ["rome_apps/a/src/actions/b/index.ts", 'const e = "Use core:github_subscribe with it.";', 1],
    ["packages/core/src/x.ts", "\nconst d = `Use ${a} or github_subscribe.`;", 2],
  ])("refuses an action for subscribing in the text of %s", (path, text, line) => {
    write(path, text);
    expect(check()).toEqual([expect.stringContaining(`${path}:${line} names an action for`)]);
  });

  it.each([
    ["packages/core/src/x.ts", 'export const X = "core:mail_subscribe";', "core:mail_subscribe"],
    ["packages/core/src/x.ts", 'defineTool({ name: "subscribe" });', "subscribe"],
    ["packages/core/src/x.ts", 'defineTool({ name: "mail-subscribe" });', "mail-subscribe"],
    ["rome_apps/a/src/actions/b/action.yaml", "name: subscribe", "a:subscribe"],
  ])("refuses a new action for subscribing in %s: %s", (path, text, name) => {
    write(path, text);
    expect(check()).toEqual([expect.stringContaining(`${path}:1 names an action ${name}.`)]);
  });

  it("allows the older actions, Composio's, and other things to subscribe to", () => {
    write(
      "packages/core/src/connections/github/watch-actions.ts",
      'const A = "core:github_subscribe"; const D = "End what core:github_subscribe began.";',
    );
    write(
      "packages/core/src/x.ts",
      '// core:github_subscribe\nconst d = "Call connector:connector_event_subscribe for it."; on({ type: "unsubscribe" });',
    );
    write("packages/core/src/x.test.ts", 'const d = "Use core:github_subscribe now.";');
    write(
      "rome_apps/connector/src/actions/connector-event-subscribe/action.yaml",
      "name: connector_event_subscribe",
    );
    write("rome_apps/a/skills/s/SKILL.md", "`subscribeToAppPath(cb)` returns an unsubscribe.");
    expect(check()).toEqual([]);
  });

  it("has the hidden actions be the older ones exactly", () => {
    for (const hidden of [[...OLDER_ACTIONS, "core:mail_subscribe"], [...OLDER_ACTIONS].slice(1)])
      expect(checkAgentEventTexts(root, new Set(hidden))).toEqual([
        expect.stringContaining("OLDER_ACTIONS holds"),
      ]);
  });
});

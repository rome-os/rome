import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { checkServicesNamed } from "./services-named.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "services-named-"));
  for (const folder of ["notion", "github-app", "mcp", "kinds/agents", "kinds/line", "kinds/email"])
    write(`${folder}/service.ts`, "export const here = true;");
  write("setup/deep/file.ts", "");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
const check = (listed = {}, about: string[] = []) => checkServicesNamed(root, { about, listed });

describe("services named in the shared code of connections", () => {
  it.each([
    'export const f = (kind: string) => kind === "notion";',
    "export const isGithub = true;",
    "// As LINE does.",
    'export const f = (kind: string) => kind === "line";',
    'export const f = (kind: string) => kind === "email";',
    'export const f = (kind: string) => kind === "agents";',
    "// The guardian's Google sign-in.",
    "export const kind = LINE_KIND;",
    'export const code = "line_not_connected";',
    'export const code = "email_not_connected";',
    'export const url = "https://github.com/login/oauth/authorize";',
  ])("refuses %s", (text) => {
    write("setup/deep/file.ts", `\n  ${text}`);
    expect(check()).toEqual([
      expect.stringMatching(/^connections\/setup\/deep\/file\.ts:2 names a service/),
    ]);
  });

  it("covers a new file, and allows one that is about services while it names one", () => {
    write("kinds/new.ts", "// As Notion does.");
    expect(check()).toEqual([expect.stringContaining("connections/kinds/new.ts:1 names")]);
    write("kinds/new.ts", "");
    write("new.ts", "// As Notion does.");
    expect(check()).toEqual([expect.stringContaining("connections/new.ts:1 names a service")]);
    expect(check({}, ["new.ts"])).toEqual([]);
    write("new.ts", "");
    expect(check({}, ["new.ts"])).toEqual([expect.stringContaining("Remove it from ABOUT")]);
  });

  it("allows tests, and words that are no name of a service", () => {
    write("setup/deep/file.test.ts", 'const kind = "notion";');
    write(
      "setup/deep/file.ts",
      'export interface F { email: string; format: "line" | "multiline" } // Agents read it over MCP: https://github.com/rome-os/rome/issues/1.',
    );
    expect(check()).toEqual([]);
  });

  it("allows a listed line once, and refuses one that is gone", () => {
    const listed = { "setup/deep/file.ts": ["// As Notion does."] };
    write("setup/deep/file.ts", "\n  // As Notion does.");
    expect(check(listed)).toEqual([]);
    write("setup/deep/file.ts", "// As Notion does.\n// As Notion does.");
    expect(check(listed)).toEqual([expect.stringContaining("file.ts:2 names a service")]);
    write("setup/deep/file.ts", "");
    expect(check(listed)).toEqual([expect.stringContaining("Remove it from NAMED")]);
  });
});

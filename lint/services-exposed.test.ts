import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "@rstest/core";
import { checkServicesExposed } from "./services-exposed.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "services-exposed-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

it("refuses a new line that takes a service whole, by its value or by its type", () => {
  write("chats/a.ts", "const label = registry.getDescriptor(kind)?.label;");
  write("core/b.ts", "import type { ConnectionDescriptor } from '../connections/types.js';");
  expect(checkServicesExposed(root, {}).more).toEqual([
    expect.stringMatching(/^chats\/a\.ts takes a service whole on 1 lines, and 0 are allowed/),
    expect.stringMatching(/^core\/b\.ts takes/),
  ]);
  expect(checkServicesExposed(root, { "chats/a.ts": 1, "core/b.ts": 1 })).toEqual({
    more: [],
    fewer: [],
  });
});

it("asks for the lower number once a line is gone", () => {
  write("chats/a.ts", "registry.getDescriptor(kind);");
  expect(checkServicesExposed(root, { "chats/a.ts": 2, "gone.ts": 1 }).fewer).toEqual([
    expect.stringContaining("on 1 lines now. Put that number in EXPOSED"),
    expect.stringContaining("gone.ts takes a service whole on 0 lines now"),
  ]);
});

it("allows connections/, tests, and the help for tests", () => {
  for (const file of ["connections/registry.ts", "chats/a.test.ts", "test/kit.ts"])
    write(file, "registry.getDescriptor(kind);");
  expect(checkServicesExposed(root, {})).toEqual({ more: [], fewer: [] });
});

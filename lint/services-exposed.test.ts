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

it("refuses a line that takes a service whole, by its value or by its type", () => {
  write("chats/a.ts", "\nconst label = registry.getDescriptor(kind)?.label;");
  write("core/b.ts", "import type { ConnectionDescriptor } from '../connections/types.js';");
  expect(checkServicesExposed(root)).toEqual([
    expect.stringMatching(/^chats\/a\.ts:2 takes a service whole/),
    expect.stringMatching(/^core\/b\.ts:1 takes a service whole/),
  ]);
});

it("allows connections/, tests, and the help for tests", () => {
  for (const file of ["connections/registry.ts", "chats/a.test.ts", "test/kit.ts"])
    write(file, "registry.getDescriptor(kind);");
  expect(checkServicesExposed(root)).toEqual([]);
});

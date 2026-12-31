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
  write("chats/a.ts", "\nconst label = registry.wholeService(kind)?.revoke;");
  write("core/b.ts", "import {\n  type Service,\n} from '../connections/service.js';");
  expect(checkServicesExposed(root)).toEqual([
    expect.stringMatching(/^chats\/a\.ts:2 takes a service or an account whole/),
    expect.stringMatching(/^core\/b\.ts:1 takes a service or an account whole/),
  ]);
});

it("refuses a line that takes a connection or an account whole", () => {
  write("chats/a.ts", "registry.wholeConnection(id).act?.callTool(name, args);");
  write("core/b.ts", "const [held] = await registry.heldOf(kind);");
  write("sync/c.ts", "await new DrizzleConnectionsRepository(db).all();");
  write("index.ts", "const repository = new DrizzleConnectionsRepository(db);");
  expect(checkServicesExposed(root).map((found) => found.split(":")[0])).toEqual([
    "chats/a.ts",
    "core/b.ts",
    "sync/c.ts",
  ]);
});

it("allows the facts of a service, and other things called a service", () => {
  write("chats/a.ts", "import type { ServiceInfo } from '../connections/types.js';");
  write("core/b.ts", "import { Service } from './service.js';\nregistry.serviceOf(kind);");
  expect(checkServicesExposed(root)).toEqual([]);
});

it("allows connections/, tests, and the help for tests", () => {
  for (const file of ["connections/registry.ts", "chats/a.test.ts", "test/kit.ts"])
    write(file, "registry.wholeService(kind);");
  expect(checkServicesExposed(root)).toEqual([]);
});

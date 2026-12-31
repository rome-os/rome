// Checks that no code outside packages/core/src/connections/ takes a service or a connection
// whole, or an account with its credential. The layers above read a few facts of each from the
// registry, and the rest stays between the connection layer and the service. Tests may take one.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The registry's readers of the whole ones, and an import of the service's type from connections/. */
const WHOLE_SERVICE =
  /\bwholeService\b|\bwholeConnection\b|\bWholeConnection\b|\bheldOf\b|\bgetRepository\b|\bnew\s+DrizzleConnectionsRepository\b|\bimport\s+(?:type\s+)?\{[^}]*\bService\b[^}]*\}\s*from\s*["'][^"']*\bconnections\/|\bconnections\/[^"'\n]*["']\)\.Service\b/g;

/** `index.ts` builds the one repository of stored connections, for the parts of connections/. */
const MAKES_THE_REPOSITORY = "index.ts";

/** Each line under `coreDir` that takes a service whole where none may. */
export function checkServicesExposed(coreDir: string): string[] {
  const found: string[] = [];
  for (const path of readdirSync(coreDir, { recursive: true, encoding: "utf8" }).sort()) {
    const file = path.replaceAll("\\", "/");
    if (!/(?<!\.test)\.tsx?$/.test(file) || /^(?:connections|test)\//.test(file)) continue;
    const text = readFileSync(join(coreDir, file), "utf8");
    for (const { 0: name, index } of text.matchAll(WHOLE_SERVICE)) {
      if (file === MAKES_THE_REPOSITORY && name.startsWith("new")) continue;
      found.push(
        `${file}:${text.slice(0, index).split("\n").length} takes a service or an account whole. Code outside connections/ reads what it needs of a service with \`registry.serviceOf\`, and of an account from its connection.`,
      );
    }
  }
  return found;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const found = checkServicesExposed(join(root, "packages", "core", "src"));
  for (const finding of found) console.error(`  - ${finding}`);
  if (found.length > 0) process.exitCode = 1;
  else
    console.log(
      "services-exposed: no code outside connections takes a service or an account whole",
    );
}

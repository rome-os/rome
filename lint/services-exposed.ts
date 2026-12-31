// Checks that no code outside packages/core/src/connections/ takes a service whole. The layers
// above read a few facts of a service from the registry, and the rest stays between the
// connection layer and the service. Tests may take one.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WHOLE_SERVICE = /\b(?:getDescriptor|ConnectionDescriptor)\b/;

/** Each line under `coreDir` that takes a service whole where none may. */
export function checkServicesExposed(coreDir: string): string[] {
  const found: string[] = [];
  for (const path of readdirSync(coreDir, { recursive: true, encoding: "utf8" }).sort()) {
    const file = path.replaceAll("\\", "/");
    if (!/(?<!\.test)\.tsx?$/.test(file) || /^(?:connections|test)\//.test(file)) continue;
    readFileSync(join(coreDir, file), "utf8")
      .split("\n")
      .forEach((line, index) => {
        if (WHOLE_SERVICE.test(line))
          found.push(
            `${file}:${index + 1} takes a service whole. Code outside connections/ reads what it needs of a service with \`registry.serviceOf\`, and of an account from its connection.`,
          );
      });
  }
  return found;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const found = checkServicesExposed(join(root, "packages", "core", "src"));
  for (const finding of found) console.error(`  - ${finding}`);
  if (found.length > 0) process.exitCode = 1;
  else console.log("services-exposed: no code outside connections takes a service whole");
}

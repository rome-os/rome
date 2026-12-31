// Checks that no code outside packages/core/src/connections/ takes a service whole. The layers
// above read a few facts of a service from the registry, and the rest stays between the
// connection layer and the service. Tests may take one.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WHOLE_SERVICE = /\b(?:getDescriptor|ConnectionDescriptor)\b/;

/** The files that still do, and on how many lines. The numbers only go down, and C10 of
 *  rome-os/rome#4387 empties the list. */
const EXPOSED: Readonly<Record<string, number>> = {
  "api/offered-kinds.ts": 5,
  "api/routes/connections.ts": 17,
  "api/routes/setups.ts": 1,
  "chat-settings/service.ts": 1,
  "chats/accounts/own-account-profiles.ts": 5,
  "chats/connected-accounts/account-links.ts": 2,
  "chats/connected-accounts/connection-ports.ts": 2,
  "concierge/on-connection.ts": 1,
  "core/connections-header.ts": 7,
  "index.ts": 8,
  "wiring/boot.ts": 1,
};

/** Each file under `coreDir` that takes a service whole on more or fewer lines than `listed`
 *  says. */
export function checkServicesExposed(coreDir: string, listed = EXPOSED): string[] {
  const found = new Map<string, number>();
  for (const path of readdirSync(coreDir, { recursive: true, encoding: "utf8" })) {
    const file = path.replaceAll("\\", "/");
    if (!/(?<!\.test)\.tsx?$/.test(file) || /^(?:connections|test)\//.test(file)) continue;
    const lines = readFileSync(join(coreDir, file), "utf8").split("\n");
    const count = lines.filter((line) => WHOLE_SERVICE.test(line)).length;
    if (count > 0) found.set(file, count);
  }
  return [...new Set([...found.keys(), ...Object.keys(listed)])].sort().flatMap((file) => {
    const [now, most] = [found.get(file) ?? 0, listed[file] ?? 0];
    if (now > most)
      return `${file} takes a service whole on ${now} lines, and ${most} are allowed. Code outside connections/ reads what it needs of a service or an account from the registry.`;
    if (now < most)
      return `${file} takes a service whole on ${now} lines now. Put that number in EXPOSED in lint/services-exposed.ts, or remove the file from it at 0.`;
    return [];
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const findings = checkServicesExposed(join(root, "packages", "core", "src"));
  for (const finding of findings) console.error(`  - ${finding}`);
  if (findings.length > 0) process.exitCode = 1;
  else console.log("services-exposed: no more code takes a service whole than is listed");
}

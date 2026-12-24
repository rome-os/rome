// Checks that Messaging is the only way to a chat app's running client: outside
// tests, only connections/held-messaging.ts takes a connection's client or
// receives from the registry. Everything else sends, receives and uses a feature
// through `Messaging` (connections/messaging/messaging.ts).

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** What reaches a client, and the files that may name it: where it is made, and
 *  the one that uses it. */
const WAYS_IN = /\b(useMessagingClient|receiveAll|AnyMessagingClient|LiveMessagingClient)\b/;
const ALLOWED = new Set([
  "connections/held-messaging.ts",
  "connections/registry.ts",
  "connections/types.ts",
  "connections/test-fixtures.ts",
  // It runs a client's receiving for the registry.
  "connections/actor/messaging-client.ts",
]);

/** Each line of `srcDir` that reaches a client without Messaging. */
export function checkMessagingOnlyWay(srcDir: string): string[] {
  return readdirSync(srcDir, { recursive: true, encoding: "utf8" })
    .map((file) => file.replaceAll("\\", "/"))
    .filter(
      (file) =>
        /\.tsx?$/.test(file) &&
        !/\.test\.tsx?$/.test(file) &&
        !file.startsWith("test/") &&
        !file.startsWith("connections/messaging/") &&
        !ALLOWED.has(file),
    )
    .sort()
    .flatMap((file) =>
      readFileSync(join(srcDir, file), "utf8")
        .split("\n")
        .flatMap((text, index) => {
          const [name] = WAYS_IN.exec(text) ?? [];
          return name
            ? [
                `${file}:${index + 1} uses ${name}. Only connections/held-messaging.ts reaches a chat app's client: call Messaging's start, send or feature instead.`,
              ]
            : [];
        }),
    );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const findings = checkMessagingOnlyWay(join(root, "packages", "core", "src"));
  for (const finding of findings) console.error(`  - ${finding}`);
  if (findings.length > 0) process.exitCode = 1;
  else console.log("messaging-only-way: only Messaging reaches a chat app's client");
}

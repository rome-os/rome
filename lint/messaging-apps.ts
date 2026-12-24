// Checks that no file of Messaging, packages/core/src/connections/messaging/,
// names a chat app, in code or in a comment. What one app needs goes in its
// adapter, under connections/kinds/. Tests may name an app.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Names an app also goes by. Its folder in connections/kinds/ gives the first. */
const OTHER_NAMES = ["lark", "wechat"];

/** Each line under `connectionsDir`/messaging/ that names an app. */
export function checkMessagingApps(connectionsDir: string): string[] {
  const names = new Set(
    readdirSync(join(connectionsDir, "kinds"))
      .map((folder) => folder.split("-")[0]!)
      // Rome's agents talk to each other through this kind, and it is no app.
      .filter((name) => name !== "agents")
      .concat(OTHER_NAMES),
  );
  // "line" is also a word, so it counts only as the app writes it or as a string.
  const named = [...names].map((name) =>
    name === "line" ? /\bLINE\b|["'`]line["'`]/ : new RegExp(name, "i"),
  );
  return readdirSync(join(connectionsDir, "messaging"), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .sort()
    .flatMap((file) =>
      readFileSync(join(connectionsDir, "messaging", file), "utf8")
        .split("\n")
        .flatMap((text, index) =>
          named.some((name) => name.test(text))
            ? [
                `connections/messaging/${file}:${index + 1} names a chat app: ${text.trim()}. Messaging treats every app the same: put what one app needs in its adapter, in connections/kinds/.`,
              ]
            : [],
        ),
    );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const findings = checkMessagingApps(join(root, "packages", "core", "src", "connections"));
  for (const finding of findings) console.error(`  - ${finding}`);
  if (findings.length > 0) process.exitCode = 1;
  else console.log("messaging-apps: no file of Messaging names a chat app");
}

// Checks that the shared code of connections/ names no service, in code or in a comment. That
// is the connection layer, the registry with what it is built of, the setup runner and the
// contract of a service. What one service needs goes in its folder, and what Rome decides about
// services goes in a table outside this code. Tests may name a service.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The shared code: files, and folders with all that is in them. */
const SHARED = [
  "access.ts",
  "actor",
  "connection-layer",
  "connection-store.ts",
  "connection.ts",
  "disconnect.ts",
  "errors.ts",
  "events.ts",
  "expiring-renewal.ts",
  "grant-accounts.ts",
  "grant-machine.ts",
  "grant.ts",
  "held-connections.ts",
  "platform.ts",
  "registry.ts",
  "repository-db.ts",
  "repository.ts",
  "schemes.ts",
  "service-adapter.ts",
  "setup",
  "status.ts",
  "types.ts",
];

/** Folders of connections/ that belong to no service. `kinds` holds more folders of services. */
const NO_SERVICE = new Set([
  "actor",
  "connection-layer",
  "inbound",
  "kinds",
  "mcp",
  "messaging",
  "oauth",
  "outbound",
  "service-icons",
  "setup",
]);

/** Names a service also goes by, and the one that reaches others for Rome. */
const OTHER_NAMES = ["lark", "wechat", "google", "microsoft", "composio"];
/** Services whose name is also a plain word. They count as the service writes itself, or as a
 *  string that is not the format of a form's field. */
const WORDS: Readonly<Record<string, RegExp>> = {
  agents: /["'`]agents["'`]/,
  email: /\bEmail\b|["'`]email["'`]/,
  line: /\bLINE\b|["'`]line["'`](?! \| "multiline")/,
};

/** The lines that still name a service, without their indent. This list only gets shorter: a
 *  new entry needs a change to rome-os/rome#4387 first. */
const NAMED: Readonly<Record<string, readonly string[]>> = {
  "connection-store.ts": ["* `custody`: GitHub's token file and shell auth). The"],
  "connection.ts": [
    "*  Feishu app's domain, which `platformOf` reads. */",
    "*  Feishu grant from before profiles names its domain only in its material. */",
  ],
  "platform.ts": ["/** The domain a grant's profile names, which `platformOf` reads for a Feishu"],
  "service-adapter.ts": [
    "/** Reads mail that is there already, such as for a search or Dream. Only Gmail and",
    "*  Outlook have it. */",
  ],
  "types.ts": ["*  account of the kind, such as Gmail's new mail. */"],
};

/** Each line of the shared code under `connectionsDir` that names a service and is not in
 *  `listed`, and each line in `listed` that is gone. */
export function checkServicesNamed(
  connectionsDir: string,
  { shared = SHARED, listed = NAMED }: { shared?: string[]; listed?: typeof NAMED } = {},
): string[] {
  const foldersIn = (folder: string) =>
    readdirSync(join(connectionsDir, folder), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map(({ name }) => name);
  const names = new Set([
    ...foldersIn(".").filter((folder) => !NO_SERVICE.has(folder)),
    ...foldersIn("kinds"),
  ]);
  const patterns = [...new Set([...names].map((name) => name.split("-")[0]!)), ...OTHER_NAMES].map(
    (name) => WORDS[name] ?? new RegExp(name, "i"),
  );
  const files = shared.flatMap((path) =>
    statSync(join(connectionsDir, path)).isDirectory()
      ? readdirSync(join(connectionsDir, path), { recursive: true, encoding: "utf8" })
          .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
          .map((file) => `${path}/${file.replaceAll("\\", "/")}`)
          .sort()
      : [path],
  );
  const left = new Map(Object.entries(listed).map(([file, lines]) => [file, [...lines]]));
  const findings = files.flatMap((file) =>
    readFileSync(join(connectionsDir, file), "utf8")
      .split("\n")
      .flatMap((line, index) => {
        const text = line.trim();
        if (!patterns.some((pattern) => pattern.test(text))) return [];
        const lines = left.get(file) ?? [];
        const at = lines.indexOf(text);
        if (at >= 0) {
          lines.splice(at, 1);
          return [];
        }
        return [
          `connections/${file}:${index + 1} names a service: ${text}. This code treats every service the same: put what one service needs in its folder.`,
        ];
      }),
  );
  for (const [file, lines] of left)
    for (const text of lines)
      findings.push(
        `connections/${file} no longer has the line: ${text}. Remove it from NAMED in lint/services-named.ts.`,
      );
  return findings;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const findings = checkServicesNamed(join(root, "packages", "core", "src", "connections"));
  for (const finding of findings) console.error(`  - ${finding}`);
  if (findings.length > 0) process.exitCode = 1;
  else
    console.log("services-named: the shared code of connections names no service but the listed");
}

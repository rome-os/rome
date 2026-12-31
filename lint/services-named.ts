// Checks that the shared code of connections/ names no service, in code or in a comment. That
// is every file outside the folders of the services, but for the few in ABOUT_SERVICES. What one
// service needs goes in its folder, and what Rome decides about services goes in a table outside
// this code. Tests may name a service.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Folders of connections/ that belong to no service. `kinds` holds more folders of services. */
const NO_SERVICE = [
  "actor",
  "connection-layer",
  "inbound",
  "mcp",
  "messaging",
  "oauth",
  "outbound",
  "service-icons",
  "setup",
];

/** Files that are about certain services, and so name them. Any other file here, a new one
 *  too, is shared code. */
const ABOUT_SERVICES: readonly string[] = [
  "agent-tools.ts",
  "chat-adapter.ts",
  "chat-ids.ts",
  "connect-card.ts",
  "email-chat-adapter.ts",
  "inbound/attachment-files.ts",
  "mail-body.ts",
  "mail-events.ts",
  "mail-intro.ts",
  "mail-item.ts",
  "mail-search.ts",
  "mail-test-account.ts",
  "oauth/descriptor.ts",
  "oauth/github-shell-integration.ts",
  "oauth/oauth-providers.ts",
  "oauth/provider-token-files.ts",
  "oauth/rome-cloud-oauth.ts",
  "outbound/send-refusals.ts",
  "providers-import.ts",
  "pull-actions.ts",
  "recorded-sends.ts",
  "test-fixtures.ts",
];

/** Names a service also goes by, and the one that reaches others for Rome. */
const OTHER_NAMES = ["lark", "wechat", "google", "microsoft", "composio"];
/** Services whose name is also a plain word. They count as the service writes itself, or as a
 *  string that is not the format of a form's field. */
const WORDS: Readonly<Record<string, RegExp>> = {
  agents: /["'`]agents["'`]|\bAGENTS_|["'`]agents_/,
  email: /\bEmail\b|\bEMAIL_|["'`]email["'`]/,
  line: /\bLINE(?:_|\b)|["'`]line_|["'`]line["'`](?! \| "multiline")/,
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
  {
    about = ABOUT_SERVICES,
    listed = NAMED,
  }: { about?: readonly string[]; listed?: typeof NAMED } = {},
): string[] {
  const all = readdirSync(connectionsDir, { recursive: true, encoding: "utf8" })
    .map((file) => file.replaceAll("\\", "/"))
    .sort();
  const folderOf = (file: string) => (file.includes("/") ? file.slice(0, file.indexOf("/")) : null);
  const names = new Set(
    all.flatMap((file) => {
      const [first, second, third] = file.split("/");
      if (first === "kinds") return third ? [second!] : [];
      return second && !NO_SERVICE.includes(first!) ? [first!] : [];
    }),
  );
  const patterns = [...new Set([...names].map((name) => name.split("-")[0]!)), ...OTHER_NAMES].map(
    (name) => WORDS[name] ?? new RegExp(name, "i"),
  );
  const namesService = (text: string) =>
    patterns.some((pattern) => pattern.test(text.replaceAll("https://github.com/", "")));
  const shared = all.filter((file) => {
    const folder = folderOf(file);
    return /(?<!\.test)\.ts$/.test(file) && (folder === null || NO_SERVICE.includes(folder));
  });
  const files = shared.filter((file) => !about.includes(file));
  const left = new Map(Object.entries(listed).map(([file, lines]) => [file, [...lines]]));
  const findings = files.flatMap((file) =>
    readFileSync(join(connectionsDir, file), "utf8")
      .split("\n")
      .flatMap((line, index) => {
        const text = line.trim();
        if (!namesService(text)) return [];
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
  for (const file of about)
    if (!shared.includes(file) || !namesService(readFileSync(join(connectionsDir, file), "utf8")))
      findings.push(
        `connections/${file} names no service. Remove it from ABOUT_SERVICES in lint/services-named.ts.`,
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

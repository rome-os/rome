// Checks how the rest of core gets a service's events: it listens
// (`Connections.listen`), and the connection layer subscribes for whoever listens.
// Outside packages/core/src/connections/connection-layer/ and tests, only the files in
// ALLOWED still subscribe by an id of their own, and what `Connections` offers is
// exactly OFFERS. Whoever listens does so before that layer starts. The public index of connections shows nothing of that layer.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const LAYER = "connections/connection-layer/";
/** What the rest of core and apps import. */
const PUBLIC = "connections/index.ts";
const CONTRACT = `${LAYER}connections.ts`;

/** The files that subscribe, and why each still does. This list only gets shorter: a new
 *  entry needs a change to rome-os/rome#4358 first. */
const ALLOWED: Readonly<Record<string, string>> = {
  "connections/github/subscriptions.ts":
    "github_subscribe and github_unsubscribe, which apps installed from outside Rome call, and a wait on a GitHub event",
};

/** What `Connections` offers. Of events, it lists them and lets others listen. A change here
 *  is a change of the design in rome-os/rome#4358. */
const OFFERS = ["accountFor", "callTool", "events", "list", "listen", "services", "tools"];

/** Where Rome starts, and who listens there. Each has to listen before the connection layer
 *  starts, which ends at the service what nobody listens to. */
const BOOT = "index.ts";
const LISTENERS = ["routineEngine", "newMail"];

const SUBSCRIBES = /\bStoredSubscriptions\b|\bstored-subscriptions\b/g;
/** The class of the connection layer can subscribe too, so others name the methods they use. */
const WHOLE_CLASS = /[:|&]\s*RomeConnections\b|\bRomeConnections\s*,[^>;]*\b(?:un)?subscribe\b/g;
const CALLS = /\bconnections\s*[?!]?\s*\.\s*(?:un)?subscribe\b/gi;

/** Each place in `srcDir` that goes past `Connections.listen`. */
export function checkConnectionEvents(srcDir: string): string[] {
  const findings: string[] = [];
  const unused = new Set(Object.keys(ALLOWED));
  const files = readdirSync(srcDir, { recursive: true, encoding: "utf8" })
    .map((file) => file.replaceAll("\\", "/"))
    .filter(
      (file) =>
        /\.tsx?$/.test(file) &&
        !/\.test\.tsx?$/.test(file) &&
        !file.startsWith("test/") &&
        !file.startsWith(LAYER),
    )
    .sort();
  for (const file of files) {
    const text = readFileSync(join(srcDir, file), "utf8");
    if (file === PUBLIC && text.includes("connection-layer/"))
      findings.push(
        `${PUBLIC} shows a part of the connection layer. Its callers are given Connections by index.ts.`,
      );
    if (file === BOOT) findings.push(...startedLate(text));
    const found = [SUBSCRIBES, CALLS, WHOLE_CLASS]
      .flatMap((pattern) => [...text.matchAll(pattern)])
      .sort((one, other) => one.index - other.index);
    if (found.length > 0 && unused.delete(file)) continue;
    for (const { 0: name, index } of found)
      findings.push(
        `${file}:${text.slice(0, index).split("\n").length} uses ${name.replace(/\s+/g, "")}. Only the connection layer subscribes at a service: call Connections.listen, and it subscribes while you listen.`,
      );
  }
  for (const file of unused)
    findings.push(
      `${file} subscribes no more. Remove it from ALLOWED in lint/connection-events.ts.`,
    );
  const offers = membersOfConnections(readFileSync(join(srcDir, CONTRACT), "utf8"));
  if (offers.join() !== OFFERS.join())
    findings.push(
      `${CONTRACT}: Connections offers ${offers.join(", ")}, and by design it offers ${OFFERS.join(", ")}.`,
    );
  return findings;
}

/** Each listener that has not listened when the connection layer starts. */
function startedLate(text: string): string[] {
  const follows = /^\s*connections\.start\(\);/m.exec(text)?.index;
  if (follows === undefined) return [`${BOOT} does not start the connection layer.`];
  return LISTENERS.filter(
    (name) => !new RegExp(`^\\s*await ${name}\\.start\\(\\);`, "m").test(text.slice(0, follows)),
  ).map(
    (name) =>
      `${BOOT} must await ${name}.start() before connections.start(): what nobody listens to then is ended at its service.`,
  );
}

/** The names the interface `Connections` has, in order, with what it extends. */
function membersOfConnections(text: string): string[] {
  const source = ts.createSourceFile(CONTRACT, text, ts.ScriptTarget.Latest);
  return source.statements
    .filter(ts.isInterfaceDeclaration)
    .filter(({ name }) => name.text === "Connections")
    .flatMap(({ members, heritageClauses = [] }) => [
      ...members.map((member) => member.name?.getText(source) ?? member.getText(source)),
      ...heritageClauses.map((clause) => clause.getText(source)),
    ])
    .sort();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const findings = checkConnectionEvents(join(root, "packages", "core", "src"));
  for (const finding of findings) console.error(`  - ${finding}`);
  if (findings.length > 0) process.exitCode = 1;
  else console.log("connection-events: only the connection layer subscribes at a service");
}

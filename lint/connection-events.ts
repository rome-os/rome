// Checks how the rest of core gets a service's events: it listens
// (`Connections.listen`), and the connection layer subscribes for whoever listens.
// Outside packages/core/src/connections/connection-layer/ and tests, only the files in
// ALLOWED still subscribe by an id of their own, and what `Connections` offers is
// exactly OFFERS. Whoever listens does so before that layer starts. The public index of
// connections shows nothing of that layer. An event that a service of the catalog has is
// asked for by its source, so only the files in NAMING write the topic it is published on,
// `provider:event:<service>.<event>`.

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
    "github_subscribe and github_unsubscribe, which apps installed from outside Rome call",
};

const TOPIC = "provider:event:";

/** The files whose code writes the topic of a service's event, and why each does. This list
 *  only gets shorter too. */
export const NAMING: Readonly<Record<string, string>> = {
  "concierge/new-mail.ts":
    "the Concierge takes new mail by a named subscription, which owes it each event",
  "connections/github/former-urls.ts":
    "publishes what GitHub posts to URLs from before each connection had its own",
  "connections/github/subscriptions.ts": "github_subscribe answers with the topics",
  "connections/github/watch-actions.ts":
    "the text of github_subscribe says which topics it answers with",
  "connections/gmail/tools.ts": "a tool's text names the event of new mail",
  "connections/outlook/tools.ts": "a tool's text names the event of new mail",
  "db/repositories/old-mail-watches.ts": "reads the mail that an older Rome published",
  "db/repositories/routines.ts": "gives an older routine the only account its service has",
  "events/event-sources.ts": "warns that nobody declares an event which is named as a service's",
  "events/retired-events.ts": "names events that no service sends any more",
  "routines/propose-routine-tool.ts":
    "a draft of a routine on a source also says what its event is published as",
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
  const unnamed = new Set(Object.keys(NAMING));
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
    const topics = topicsIn(file, text);
    if (topics.length > 0 && !unnamed.delete(file))
      for (const line of topics)
        findings.push(
          `${file}:${line} writes ${TOPIC}. A service's event is asked for by its source: hand { service, event, args } to Connections.listen.`,
        );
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
  for (const file of unnamed)
    findings.push(
      `${file} writes ${TOPIC} no more. Remove it from NAMING in lint/connection-events.ts.`,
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

/** The line of each string in `text` that has the topic of a service's event. */
function topicsIn(file: string, text: string): number[] {
  if (!text.includes(TOPIC)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const lines: number[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isStringLiteralLike(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddleOrTemplateTail(node)) &&
      node.text.includes(TOPIC)
    )
      lines.push(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return lines;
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
  else
    console.log(
      "connection-events: only the connection layer subscribes at a service, and events are asked for by source",
    );
}

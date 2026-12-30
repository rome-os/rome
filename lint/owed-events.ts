// Checks who is owed events. `Events.subscribe` stores each event until its one named user
// has taken it. Outside packages/core/src/events/ and tests, only the files in ALLOWED may
// call it. Everything else uses `Events.listen`, or `Connections.listen` for what happens
// at a service.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/** Who is owed events, and why. This list is closed: a new entry needs a change to
 *  rome-os/rome#4358 first. */
const ALLOWED: Readonly<Record<string, string>> = {
  "concierge/mail-subscriptions.ts":
    "the Concierge's new mail, of which none may be lost while Rome is off or cannot read it",
};

/** How a value that holds the bus is called where its type is not written. */
const BUS_NAME = /^#?(events|eventBus|bus)$/;
const BUS_TYPE = /^(Events|(Pick|Omit)<Events\b)/;

/** Each place in `srcDir` that is owed events and may not be. */
export function checkOwedEvents(srcDir: string): string[] {
  const findings: string[] = [];
  const unused = new Set(Object.keys(ALLOWED));
  const files = readdirSync(srcDir, { recursive: true, encoding: "utf8" })
    .map((file) => file.replaceAll("\\", "/"))
    .filter(
      (file) =>
        /\.tsx?$/.test(file) &&
        !/\.test\.tsx?$/.test(file) &&
        !file.startsWith("test/") &&
        !file.startsWith("events/"),
    )
    .sort();
  for (const file of files) {
    const text = readFileSync(join(srcDir, file), "utf8");
    if (!/\bsubscribe\b/.test(text)) continue;
    const lines = namedSubscribes(file, text);
    if (lines.length > 0 && unused.delete(file)) continue;
    for (const line of lines)
      findings.push(
        `${file}:${line} is owed events by name. Only the Concierge's mail is: call Events.listen, or Connections.listen for what happens at a service.`,
      );
  }
  for (const file of unused)
    findings.push(`${file} is owed no events. Remove it from ALLOWED in lint/owed-events.ts.`);
  return findings;
}

/** The lines that call `subscribe` of the bus, or ask for a part of the bus that has it. */
function namedSubscribes(file: string, text: string): number[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const buses = new Set<string>();
  const found: ts.Node[] = [];
  const nameOf = (node: ts.Node): string | undefined =>
    ts.isPropertyAccessExpression(node)
      ? node.name.text
      : ts.isIdentifier(node)
        ? node.text
        : ts.isNonNullExpression(node) || ts.isParenthesizedExpression(node)
          ? nameOf(node.expression)
          : undefined;
  const visit = (node: ts.Node, act: (node: ts.Node) => void): void => {
    act(node);
    ts.forEachChild(node, (child) => visit(child, act));
  };
  visit(source, (node) => {
    if (
      (ts.isVariableDeclaration(node) ||
        ts.isParameter(node) ||
        ts.isPropertyDeclaration(node) ||
        ts.isPropertySignature(node)) &&
      (BUS_TYPE.test(node.type?.getText(source) ?? "") ||
        ("initializer" in node && /^new Events\(/.test(node.initializer?.getText(source) ?? "")))
    )
      buses.add(node.name.getText(source));
  });
  visit(source, (node) => {
    if (ts.isTypeReferenceNode(node) && /^Pick<Events,[^>]*"subscribe"/.test(node.getText(source)))
      found.push(node);
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    if (node.expression.name.text !== "subscribe") return;
    const bus = nameOf(node.expression.expression);
    if (bus === undefined) return;
    // Others called `events` take only a function.
    if (buses.has(bus) || (BUS_NAME.test(bus) && node.arguments.length > 1)) found.push(node);
  });
  return found.map((node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const findings = checkOwedEvents(join(root, "packages", "core", "src"));
  for (const finding of findings) console.error(`  - ${finding}`);
  if (findings.length > 0) process.exitCode = 1;
  else console.log("owed-events: only the Concierge's mail is owed");
}

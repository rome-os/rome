import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { checkConnectionEvents, NAMING } from "./connection-events.js";

const CONTRACT = "connections/connection-layer/connections.ts";
const OFFERS =
  "services(): void; list(): void; tools(): void; accountFor(): void; callTool(): void; events(): void; listen(): void;";
const BOOT = "await routineEngine.start();\nawait newMail.start();\nconnections.start();";
const OLDER = 'import type { StoredSubscriptions } from "./stored-subscriptions.js";';
const TOPIC = 'const topic = "provider:event:github.push";';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "connection-events-"));
  write(CONTRACT, `export interface Connections { ${OFFERS} }`);
  for (const file of Object.keys(NAMING)) write(file, TOPIC);
  write("connections/github/subscriptions.ts", OLDER + TOPIC);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

describe("how core gets a service's events", () => {
  it.each([
    "connections.subscribe(id, to);",
    "this.deps.connections\n  .unsubscribe(id);",
    "deps.connections?.subscribe(id, to);",
    "function wait(rome: RomeConnections) {}",
    'function wait(rome: Pick<RomeConnections, "subscribe">) {}',
    'function end(rome: Pick<RomeConnections, "list" | "unsubscribe">) {}',
    'import type { StoredSubscriptions } from "../connections/connection-layer/connections.js";',
    'export * from "./connection-layer/stored-subscriptions.js";',
  ])("refuses %s outside the connection layer", (text) => {
    write("routines/wait.ts", `\n${text}`);
    const findings = checkConnectionEvents(root);
    expect(findings).not.toEqual([]);
    for (const finding of findings) expect(finding).toMatch(/^routines\/wait\.ts:2 uses /);
  });

  it("allows it in the connection layer and in tests, and other things to subscribe to", () => {
    write("connections/connection-layer/following.ts", OLDER);
    write("routines/wait.test.ts", "connections.subscribe(id, to);");
    write("test/kit.ts", "connections.subscribe(id, to);");
    write("index.ts", `const connections = new RomeConnections(deps);\n${BOOT}`);
    write("connections/app.ts", 'let own: Pick<RomeConnections, "callToolOn">;');
    write("apps/catalog.ts", "appCatalog.subscribe(reload); events.subscribe(topic, name);");
    expect(checkConnectionEvents(root)).toEqual([]);
  });

  it("refuses the connection layer in the public index of connections", () => {
    write(
      "connections/index.ts",
      'export { RomeConnections } from "./connection-layer/connections.js";',
    );
    expect(checkConnectionEvents(root)).toEqual([
      expect.stringMatching(/^connections\/index\.ts shows a part of the connection layer/),
    ]);
  });

  it("has a file that subscribes no more taken off the list", () => {
    write("connections/github/subscriptions.ts", `connections.listen(source, on);${TOPIC}`);
    expect(checkConnectionEvents(root)).toEqual([
      expect.stringMatching(/^connections\/github\/subscriptions\.ts subscribes no more/),
    ]);
  });

  it.each([
    ["after it", "await routineEngine.start();\nconnections.start();\nawait newMail.start();"],
    ["unawaited", "await routineEngine.start();\nnewMail.start();\nconnections.start();"],
    ["never", "await routineEngine.start();\n// await newMail.start();\nconnections.start();"],
  ])("refuses a listener that starts %s", (_when, text) => {
    write("index.ts", text);
    expect(checkConnectionEvents(root)).toEqual([
      expect.stringMatching(/^index\.ts must await newMail\.start\(\) before/),
    ]);
  });

  it.each([
    'trigger({ eventName: "provider:event:github.push" });',
    "events.listen(`provider:event:gmail.new_message`, heard);",
    "const topic = `provider:event:${service}.${event}`;",
    "const topic = `${kind} of provider:event:${service}`;",
  ])("refuses %s, which names an event past its source", (text) => {
    write("routines/wait.ts", `\n${text}`);
    expect(checkConnectionEvents(root)).toEqual([
      expect.stringMatching(/^routines\/wait\.ts:2 writes provider:event:/),
    ]);
  });

  it("allows that name in a comment, in the connection layer and in tests", () => {
    write("routines/wait.ts", "// A provider:event:<service>.<event> of an older routine.");
    write("connections/connection-layer/meant.ts", TOPIC);
    write("routines/wait.test.ts", TOPIC);
    expect(checkConnectionEvents(root)).toEqual([]);
  });

  it("has a file that names no event any more taken off the list", () => {
    write("connections/gmail/tools.ts", "");
    expect(checkConnectionEvents(root)).toEqual([
      expect.stringMatching(/^connections\/gmail\/tools\.ts writes provider:event: no more/),
    ]);
  });

  it.each([
    `export interface Connections { ${OFFERS} subscribe(): void; }`,
    `export interface Connections extends StoredSubscriptions { ${OFFERS} }`,
    `export interface Connections { ${OFFERS.replace("listen(): void;", "")} }`,
  ])("refuses %s", (text) => {
    write(CONTRACT, text);
    expect(checkConnectionEvents(root)).toEqual([
      expect.stringMatching(/^connections\/connection-layer\/connections\.ts: Connections offers /),
    ]);
  });
});

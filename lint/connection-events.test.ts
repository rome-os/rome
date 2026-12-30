import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { checkConnectionEvents } from "./connection-events.js";

const CONTRACT = "connections/connection-layer/connections.ts";
const OFFERS =
  "services(): void; list(): void; tools(): void; accountFor(): void; callTool(): void; events(): void; listen(): void;";
const OLDER = 'import type { StoredSubscriptions } from "./stored-subscriptions.js";';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "connection-events-"));
  write(CONTRACT, `export interface Connections { ${OFFERS} }`);
  write("connections/github/subscriptions.ts", OLDER);
  write("concierge/new-mail.ts", OLDER);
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
    write("index.ts", "const connections = new RomeConnections(deps);\nconnections.start();");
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
    write("concierge/new-mail.ts", "connections.listen(source, on);");
    expect(checkConnectionEvents(root)).toEqual([
      expect.stringMatching(/^concierge\/new-mail\.ts subscribes no more/),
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

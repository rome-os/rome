import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "@rstest/core";
import { checkOwedEvents } from "./owed-events.js";

const OWED = "class Mail { constructor(events: Events) { events.subscribe(topic, name); } }";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "owed-events-"));
  write("concierge/mail-subscriptions.ts", OWED);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

it.each([
  "events.subscribe(topic, name).attach(handler);",
  "this.deps.events\n  .subscribe(topic, name);",
  "this.#events!.subscribe(topic, name);",
  "function wait(from: Events) { from.subscribe(topic, name); }",
  'class Wait { constructor(private readonly from: Pick<Events, "listen" | "subscribe">) {} }',
  "const all = new Events(db); all.subscribe(topic, name);",
])("refuses %s outside events/", (text) => {
  write("routines/wait.ts", `\n${text}`);
  const findings = checkOwedEvents(root);
  expect(findings).not.toEqual([]);
  for (const finding of findings) expect(finding).toMatch(/^routines\/wait\.ts:2 is owed events/);
});

it("allows it in events/ and in tests, and other things to subscribe to", () => {
  write("events/event-service.ts", OWED);
  write("routines/wait.test.ts", OWED);
  write("test/kit.ts", OWED);
  write(
    "sessions/said.ts",
    "deps.events.subscribe((event) => keep(event)); activity.subscribe(owner, emit);",
  );
  write("routines/listen.ts", "function on(events: Events) { events.listen(topic, listener); }");
  expect(checkOwedEvents(root)).toEqual([]);
});

it("has a file that is owed nothing taken off the list", () => {
  write("concierge/mail-subscriptions.ts", "events.listen(topic, listener);");
  expect(checkOwedEvents(root)).toEqual([
    expect.stringMatching(/^concierge\/mail-subscriptions\.ts is owed no events/),
  ]);
});

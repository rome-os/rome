import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@rstest/core";
import { parse as parseYaml } from "yaml";
import { EVENT_ADAPTERS, adapterForEvent, retiredSources } from "./registry.js";

interface EventSource {
  events: string;
  types?: string[];
  ensureAction: string;
}

const declaredSources = async (): Promise<EventSource[]> => {
  const path = fileURLToPath(new URL("../../app.yaml", import.meta.url));
  return (parseYaml(await readFile(path, "utf-8")) as { eventSources: EventSource[] }).eventSources;
};

describe("the declared events", () => {
  it("declares exactly the events each adapter can subscribe to by name", async () => {
    const sources = await declaredSources();
    for (const watchable of EVENT_ADAPTERS) {
      const declared = sources.filter((s) => s.events.includes(`:${watchable.source}.`));
      const listened = watchable.events;
      expect({ source: watchable.source, events: declared.map((s) => s.events).sort() }).toEqual({
        source: watchable.source,
        events: [...new Set(listened)].sort(),
      });
      for (const source of declared) {
        expect(source).toEqual({ events: source.events, ensureAction: "connector_event_ensure" });
      }
    }
  });

  it("names each source once", () => {
    const sources = EVENT_ADAPTERS.map((a) => a.source);
    expect(new Set(sources).size).toBe(sources.length);
  });
});

describe("retired sources", () => {
  it("lists every source as retired, with its label", () => {
    expect(retiredSources()).toEqual([
      { source: "googlecalendar", label: "Google Calendar" },
      { source: "linear", label: "Linear" },
      { source: "stripe", label: "Stripe" },
      { source: "github", label: "GitHub" },
      { source: "notion", label: "Notion" },
    ]);
  });

  it("keeps a retired source's events reaching a defer", () => {
    for (const { source, events } of EVENT_ADAPTERS)
      for (const event of events) expect(adapterForEvent(event)?.source).toBe(source);
  });

  it("leaves GitHub's events to core", async () => {
    expect(adapterForEvent("provider:event:github.workflow_run")).toBeUndefined();
    expect((await declaredSources()).map((s) => s.events).join()).not.toContain("github");
  });
});

describe("dispatch through the registry", () => {
  const read = (path: string) => readFile(fileURLToPath(new URL(path, import.meta.url)), "utf-8");

  it("leaves the watch actions and the shared code naming no source", async () => {
    const files = [
      "../actions/connector-watch-sources/index.ts",
      "../actions/connector-watch-ensure/index.ts",
      "../actions/connector-watch-normalize/index.ts",
      "../actions/connector-watch-release/index.ts",
      "../actions/connector-event-ensure/index.ts",
      "./env.ts",
      "./registry.ts",
      "./types.ts",
      "./shared/composio.ts",
      "./shared/composio-services.ts",
    ];
    for (const file of files) {
      const code = (await read(file))
        .split("\n")
        .filter((line) => !/^\s*(\/\/|\*|\/\*\*)/.test(line))
        .filter((line) => !/^import /.test(line))
        .join("\n");
      const named = EVENT_ADAPTERS.map((a) => a.source).filter((source) =>
        code.includes(`"${source}"`),
      );
      expect({ file, named }).toEqual({ file, named: [] });
    }
  });
});

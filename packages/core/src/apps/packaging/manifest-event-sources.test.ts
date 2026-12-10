import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@rstest/core";
import { parse as parseYaml } from "yaml";
import { AppManifestSchema } from "./manifest.js";

const base = { formatVersion: 1, id: "events-app", version: "0.0.1", description: "for agents" };
const github = {
  events: "provider:event:github.*",
  keys: [["repository.full_name"], ["organization.login"]],
  types: ["push", "workflow_run"],
  ensureAction: "events_ensure",
};

describe("AppManifestSchema eventSources", () => {
  it("accepts a source with keys and types", () => {
    expect(AppManifestSchema.parse({ ...base, eventSources: [github] }).eventSources).toEqual([
      github,
    ]);
  });

  it("accepts a source without keys or types", () => {
    const source = { events: "provider:event:gmail.*", ensureAction: "events_ensure" };
    expect(AppManifestSchema.parse({ ...base, eventSources: [source] }).eventSources).toEqual([
      source,
    ]);
  });

  it("rejects types when the events glob has no single *", () => {
    expect(() =>
      AppManifestSchema.parse({
        ...base,
        eventSources: [{ ...github, events: "provider:event:github.push" }],
      }),
    ).toThrow(/exactly one \*/);
  });

  it("rejects an empty key set, a missing ensureAction, and unknown fields", () => {
    for (const source of [
      { ...github, keys: [[]] },
      { events: github.events },
      { ...github, scope: "repo" },
    ]) {
      expect(AppManifestSchema.safeParse({ ...base, eventSources: [source] }).success).toBe(false);
    }
  });

  it("parses the connector app's declaration", async () => {
    const path = fileURLToPath(
      new URL("../../../../../rome_apps/connector/app.yaml", import.meta.url),
    );
    const manifest = AppManifestSchema.parse(parseYaml(await readFile(path, "utf-8")));
    const [github, ...exact] = manifest.eventSources ?? [];
    expect(github).toEqual(
      expect.objectContaining({
        events: "provider:event:github.*",
        keys: [["repository.full_name"], ["organization.login"]],
        ensureAction: "connector_event_ensure",
      }),
    );
    // Every other event is declared by its exact name, with no key. Gmail's new
    // mail comes from Rome's own connection, no longer through Composio.
    const names = exact.map((source) => source.events);
    expect(names).toContain("provider:event:google.gmail_new_message");
    expect(names).not.toContain("provider:event:gmail.gmail_new_gmail_message");
    for (const source of exact) {
      expect(source).toEqual({
        events: expect.stringMatching(/^provider:event:[a-z]+\.[a-z_]+$/),
        ensureAction: "connector_event_ensure",
      });
    }
    expect(manifest.eventSources?.[0]?.types).toEqual(
      expect.arrayContaining(["workflow_run", "pull_request", "check_suite"]),
    );
  });
});

describe("AppManifestSchema watchProvider", () => {
  const provider = {
    sources: "watch_sources",
    ensure: "watch_ensure",
    normalize: "watch_normalize",
    release: "watch_release",
  };

  it("accepts the four actions an app provides watch through", () => {
    expect(AppManifestSchema.parse({ ...base, watchProvider: provider }).watchProvider).toEqual(
      provider,
    );
  });

  it("rejects a missing action and unknown fields", () => {
    const { release: _release, ...missing } = provider;
    expect(() => AppManifestSchema.parse({ ...base, watchProvider: missing })).toThrow();
    expect(() =>
      AppManifestSchema.parse({ ...base, watchProvider: { ...provider, extra: "x" } }),
    ).toThrow();
    // Only its own actions: a namespaced name could point at another app's.
    expect(() =>
      AppManifestSchema.parse({
        ...base,
        watchProvider: { ...provider, release: "connector:connector_github_unsubscribe" },
      }),
    ).toThrow();
  });

  it("is declared by the connector app", async () => {
    const path = fileURLToPath(
      new URL("../../../../../rome_apps/connector/app.yaml", import.meta.url),
    );
    const manifest = AppManifestSchema.parse(parseYaml(await readFile(path, "utf-8")));
    expect(manifest.watchProvider).toEqual({
      sources: "connector_watch_sources",
      ensure: "connector_watch_ensure",
      normalize: "connector_watch_normalize",
      release: "connector_watch_release",
    });
  });
});

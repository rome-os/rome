import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppRuntimeRepositories } from "@rome-os/app-runtime";
import { describe, expect, it, rs } from "@rstest/core";
import { createEmptyLegacyArtifactBindings } from "../apps/artifact-id.js";
import type { AppCatalog } from "../apps/catalog.js";
import type { ArtifactRef, ResolvedApp } from "../apps/state.js";
import type { DrizzleDb } from "../db/index.js";
import { createAppActionsSubscriber, registerLazyAppActions } from "./app-actions-wiring.js";
import { ActionEngine } from "../apps/actions/engine.js";
import { createActionEngineRepos, createTestDb } from "../test/db.js";
import { actionExecutions, executionJournal } from "../db/schema.js";
import { ActionLoader } from "../apps/actions/loader.js";
import { ActionRegistryImpl } from "../apps/actions/registry.js";

function resolvedApp(appId: string, actions: ArtifactRef[]): ResolvedApp {
  return {
    appId,
    state: "installed",
    enabled: true,
    firstParty: false,
    source: { mode: "bundle", path: "/tmp/unused" },
    installedHash: "0".repeat(64),
    installedVersion: "0.0.1",
    lastError: null,
    updatedAt: new Date(0).toISOString(),
    manifest: {
      id: appId,
      version: "0.0.1",
      description: "Test app",
      agents: [],
      actions: [],
      skills: [],
      hooks: [],
    },
    rootPath: "/tmp/unused",
    resolveRoot: "/tmp/unused",
    displayName: "Test App",
    iconAbsolutePath: undefined,
    artifacts: { agent: [], action: actions, skill: [], hook: [] },
    web: null,
    api: null,
    db: null,
  };
}

describe("createAppActionsSubscriber", () => {
  it("warns with the app actions that failed to initialize on a catalog event", async () => {
    const root = await mkdtemp(join(tmpdir(), "rome-app-actions-"));
    try {
      // A valid action.yaml with no entry module: the loader accepts the
      // config, and instantiation fails.
      const actionDir = join(root, "sync");
      await mkdir(actionDir, { recursive: true });
      await writeFile(
        join(actionDir, "action.yaml"),
        [
          "name: sync",
          "type: custom",
          "description: Syncs the feed.",
          "complexity: simple",
          "speed: fast",
          "reliability: high",
          "sideEffects: write",
          "",
        ].join("\n"),
      );
      const app = resolvedApp("feeds", [
        {
          kind: "action",
          publicName: "sync",
          aliases: [],
          ownerType: "app",
          ownerId: "feeds",
          absolutePath: actionDir,
          formatVersion: 2,
        },
      ]);
      const catalog = {
        get: (appId: string) => (appId === app.appId ? app : null),
        listArtifacts: (kind: "action") => app.artifacts[kind],
      } as unknown as AppCatalog;
      const identity = { legacyBindings: createEmptyLegacyArtifactBindings() };
      const actionLoader = new ActionLoader(identity);
      await actionLoader.loadFromCatalog(catalog);
      const actionRegistry = new ActionRegistryImpl(identity);
      const log = { warn: rs.fn() };
      const subscriber = createAppActionsSubscriber(
        actionLoader,
        actionRegistry,
        catalog,
        {},
        {
          db: {} as DrizzleDb,
          actionEngine: {} as ActionEngine,
          repositories: {} as AppRuntimeRepositories,
        },
        log,
      );

      await subscriber({ appId: "feeds", change: "changed", current: app });

      expect(actionRegistry.has("feeds:sync")).toBe(false);
      expect(log.warn).toHaveBeenCalledWith("some app actions failed to initialize", {
        appId: "feeds",
        failed: [
          {
            name: "feeds:sync",
            ownerId: "feeds",
            error: expect.stringMatching(/No entry module found/),
          },
        ],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("app actions with secret arguments", () => {
  it("keeps a secret its action.yaml declares out of the records of a lazily loaded action", async () => {
    const root = await mkdtemp(join(tmpdir(), "rome-app-secrets-"));
    const testDb = createTestDb();
    try {
      const secret = "t".repeat(48);
      for (const [name, body] of [
        ["sync", "return { status: 'ok' };"],
        ["follow", "await deps.appContext.runAction('feeds:sync', args); return { status: 'ok' };"],
      ]) {
        const dir = join(root, name);
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, "action.yaml"),
          [
            `name: ${name}`,
            "type: custom",
            "description: Test.",
            "complexity: simple",
            "speed: fast",
            "reliability: high",
            "sideEffects: write",
            "secretArgs: [token]",
            "",
          ].join("\n"),
        );
        await writeFile(
          join(dir, "index.js"),
          `export default (config, deps) => ({ config, async execute(args) { ${body} } });\n`,
        );
      }
      const ref = (name: string): ArtifactRef => ({
        kind: "action",
        publicName: name,
        aliases: [],
        ownerType: "app",
        ownerId: "feeds",
        absolutePath: join(root, name),
        formatVersion: 2,
      });
      const app = resolvedApp("feeds", [ref("sync"), ref("follow")]);
      const catalog = {
        get: (appId: string) => (appId === app.appId ? app : null),
        listArtifacts: (kind: "action") => app.artifacts[kind],
      } as unknown as AppCatalog;
      const identity = { legacyBindings: createEmptyLegacyArtifactBindings() };
      const actionLoader = new ActionLoader(identity);
      await actionLoader.loadFromCatalog(catalog);
      const actionRegistry = new ActionRegistryImpl(identity);
      const engine = new ActionEngine(actionRegistry, createActionEngineRepos(testDb.db));
      registerLazyAppActions(
        actionLoader,
        actionRegistry,
        catalog,
        {},
        { db: testDb.db, actionEngine: engine, repositories: {} as AppRuntimeRepositories },
      );

      await engine.run("feeds:follow", { token: secret }, { initiator: "test" });

      const executions = await testDb.db.select().from(actionExecutions);
      const journal = await testDb.db.select().from(executionJournal);
      expect(executions.map((row) => row.actionName).sort()).toEqual([
        "feeds:follow",
        "feeds:sync",
      ]);
      expect(journal.map((row) => row.args)).toEqual([{ token: { secret: true } }]);
      expect(JSON.stringify([executions, journal])).not.toContain(secret);
    } finally {
      testDb.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

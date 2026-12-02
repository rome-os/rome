import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { ActionEngine } from "../apps/actions/engine.js";
import { ActionRegistryImpl } from "../apps/actions/registry.js";
import { SettingsRepository } from "../db/repositories/settings.js";
import { createActionEngineRepos, createTestDb, type TestDb } from "../test/db.js";
import { nextSpeed, registerCallVoiceAction } from "./call-voice-action.js";
import { createSpeakingChanges, VOICE_SPEAKING_SETTING_KEY } from "./speaking-settings.js";

let testDb: TestDb;
let settings: SettingsRepository;
let engine: ActionEngine;
let heard: ReturnType<typeof rs.fn>;
let fork: ReturnType<typeof rs.fn>;

beforeEach(() => {
  testDb = createTestDb();
  settings = new SettingsRepository(testDb.db);
  const registry = new ActionRegistryImpl();
  const changes = createSpeakingChanges();
  heard = rs.fn();
  changes.subscribe(heard);
  registerCallVoiceAction(registry, { settingsRepo: settings, changes });
  fork = rs.fn(() => {
    throw new Error("It must run in main, where the conversations are");
  });
  engine = new ActionEngine(registry, createActionEngineRepos(testDb.db), {
    processRole: "main",
    workerWarmPoolSize: 0,
    isFirstPartyAction: (name) => name === "core:set_call_voice",
    actionWorkerFork: fork,
  });
});
afterEach(() => testDb.close());

const change = (args: Record<string, unknown>) =>
  engine.run("core:set_call_voice", args, {
    actor: { kind: "guardian", userId: "guardian", via: "cookie" },
  });
const stored = () => settings.get(VOICE_SPEAKING_SETTING_KEY);

describe("the next speed", () => {
  it("moves one step among the speeds Settings offers, and stays at either end", () => {
    expect(nextSpeed(1, "slower")).toBe(0.9);
    expect(nextSpeed(1, "faster")).toBe(1.1);
    expect(nextSpeed(0.9, "slower")).toBe(0.9);
    expect(nextSpeed(1.3, "faster")).toBe(1.3);
    // A stored speed Settings does not offer moves to the nearest one that way.
    expect(nextSpeed(0.8, "faster")).toBe(0.9);
    expect(nextSpeed(1.15, "slower")).toBe(1.1);
    expect(nextSpeed(1.3, "normal")).toBe(1);
  });
});

describe("core:set_call_voice", () => {
  it("speaks a step slower in the voice already picked, saves it and tells live calls, in main", async () => {
    await settings.set(VOICE_SPEAKING_SETTING_KEY, { voice: "Reid", speed: 1.2 });
    expect(await change({ speed: "slower" })).toEqual({
      status: "ok",
      data: { voice: "Reid", speed: 1.1, changed: true },
    });
    expect(await stored()).toEqual({ voice: "Reid", speed: 1.1 });
    expect(heard).toHaveBeenCalledExactlyOnceWith({ voice: "Reid", speed: 1.1 });
    expect(fork).not.toHaveBeenCalled();
  });

  it("starts from the defaults when nothing was picked", async () => {
    expect(await change({ speed: "faster" })).toMatchObject({
      data: { voice: "Iris", speed: 1.1 },
    });
  });

  it("changes the voice, and both at once", async () => {
    expect(await change({ voice: "Adrian" })).toMatchObject({
      data: { voice: "Adrian", speed: 1, changed: true },
    });
    expect(await change({ voice: "Grace", speed: "slower" })).toMatchObject({
      data: { voice: "Grace", speed: 0.9, changed: true },
    });
    expect(await stored()).toEqual({ voice: "Grace", speed: 0.9 });
  });

  it("says it is already at the slowest, and writes nothing", async () => {
    await settings.set(VOICE_SPEAKING_SETTING_KEY, { voice: "Iris", speed: 0.9 });
    expect(await change({ speed: "slower" })).toEqual({
      status: "ok",
      data: { voice: "Iris", speed: 0.9, changed: false, atLimit: true },
    });
    expect(heard).not.toHaveBeenCalled();
  });

  for (const args of [{}, { voice: "Nobody" }, { speed: "fast" }, { speed: 1.2 }]) {
    it(`refuses ${JSON.stringify(args)} without writes`, async () => {
      expect(await change(args)).toMatchObject({ status: "error" });
      expect(await stored()).toBeNull();
      expect(heard).not.toHaveBeenCalled();
    });
  }
});

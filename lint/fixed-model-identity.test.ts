import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@rstest/core";
import {
  MODEL_CATALOG,
  LEGACY_MODEL_SELECTIONS,
  canonicalModelSelection,
  modelDisplayName,
  readModelSelectionInput,
} from "../packages/api-types/src/models.js";

describe("fixed model identity", () => {
  it.each(Object.entries(LEGACY_MODEL_SELECTIONS))("reads old choice %s as %s", (old, key) => {
    expect(readModelSelectionInput(old)).toBe(key);
    expect(readModelSelectionInput(key)).toBe(key);
  });
  it("reads the old Opus choice as its line's newest model, with exact context and decimal notation", () => {
    expect(canonicalModelSelection("claude-opus")).toBe("anthropic/claude-opus-5-6[1m]");
    expect(canonicalModelSelection("gpt-6-1-sol")).toBe("openai/gpt-6.1-sol");
    expect(canonicalModelSelection("anthropic/claude-opus-4-8")).toBeNull();
    for (const entry of MODEL_CATALOG)
      expect(`${entry.providerId}/${entry.modelId}`).toBe(entry.id);
    expect(new Set(MODEL_CATALOG.map((entry) => entry.id)).size).toBe(MODEL_CATALOG.length);
  });
  it.each([
    "opus",
    "default",
    "latest",
    "unknown",
    null,
    {},
  ])("rejects unknown new choice %j without guessing a model", (value) => {
    expect(() => readModelSelectionInput(value)).toThrow();
  });
  it("keeps Auto a strategy and unknown runtime names unchanged", () => {
    expect(readModelSelectionInput("auto")).toBe("auto");
    expect(readModelSelectionInput(undefined)).toBeUndefined();
    expect(modelDisplayName("unknown")).toBe("unknown");
  });
  // The phone apps keep the names too, for an instance or a message that sends none.
  it.each([
    ["iOS", "ios/Rome/Networking/ModelNames.swift"],
    ["Android", "android/app/src/main/java/cc/romeos/mobile/chat/TurnError.kt"],
  ])("gives every model its name in the %s app", (_app, path) => {
    const source = readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8");
    const rows = source.matchAll(/^\s*"([^"]+)"(?::| to) "([^"]+)",$/gm);
    const names = Object.fromEntries([...rows].map(([, id, name]) => [id, name]));
    expect(names).toMatchObject(
      Object.fromEntries(MODEL_CATALOG.map(({ modelId, name }) => [modelId, name])),
    );
    for (const [id, name] of Object.entries(names)) expect(modelDisplayName(id)).toBe(name);
  });
});

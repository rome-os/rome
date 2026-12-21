import { describe, expect, it } from "@rstest/core";
import { commitCreditChoices } from "./choices.js";

function memorySettings() {
  const values = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => (values.get(key) as T) ?? null,
    update: <T>(key: string, change: (stored: unknown) => T): T => {
      const value = change(values.get(key) ?? null);
      values.set(key, value);
      return value;
    },
  };
}

describe("commit credit choices", () => {
  it("keeps a no until the person takes it back", async () => {
    const choices = commitCreditChoices(memorySettings());
    expect(await choices.declined("mei")).toBe(false);
    await choices.decline("mei");
    await choices.decline("mei");
    expect(await choices.declined("mei")).toBe(true);
    expect(await choices.declined("lin")).toBe(false);
    await choices.undecline("mei");
    expect(await choices.declined("mei")).toBe(false);
  });

  it("asks each person once", async () => {
    const choices = commitCreditChoices(memorySettings());
    expect(await choices.markAsked("mei")).toBe(false);
    expect(await choices.markAsked("mei")).toBe(true);
    expect(await choices.asked("mei")).toBe(true);
    expect(await choices.asked("lin")).toBe(false);
  });
});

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

  it("tells each person once where no card shows", async () => {
    const choices = commitCreditChoices(memorySettings());
    expect(await choices.markAsked("mei")).toBe(false);
    expect(await choices.markAsked("mei")).toBe(true);
    expect(await choices.markAsked("lin")).toBe(false);
  });

  it("tells a removed account from a never, and forgets both on a link", async () => {
    const choices = commitCreditChoices(memorySettings());
    expect(await choices.markAsked("mei")).toBe(false);
    await choices.markRemoved("mei");
    expect(await choices.removed("mei")).toBe(true);
    // Told again where no card shows.
    expect(await choices.markAsked("mei")).toBe(false);
    expect(await choices.declined("mei")).toBe(false);
    await choices.decline("lin");
    expect(await choices.removed("lin")).toBe(false);
    await choices.linked("mei");
    await choices.linked("lin");
    expect(await choices.removed("mei")).toBe(false);
    expect(await choices.declined("lin")).toBe(false);
  });

  it("keeps a never stored before removals were told apart", async () => {
    const settings = memorySettings();
    settings.update("commitCredit", () => ({ declined: ["mei"], asked: ["mei"] }));
    const choices = commitCreditChoices(settings);
    expect(await choices.declined("mei")).toBe(true);
    expect(await choices.removed("mei")).toBe(false);
  });
});

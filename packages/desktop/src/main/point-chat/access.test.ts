import { beforeEach, describe, expect, it, rs } from "@rstest/core";

const electron = rs.hoisted(() => ({
  trusted: false,
  prompts: 0,
  opened: [] as string[],
}));

rs.mock("electron", () => ({
  systemPreferences: {
    isTrustedAccessibilityClient: (prompt: boolean) => {
      if (prompt) electron.prompts += 1;
      return electron.trusted;
    },
  },
  shell: {
    openExternal: async (url: string) => {
      electron.opened.push(url);
    },
  },
}));

import { SHARE_SELECTION_REQUESTED_KEY } from "../share-shortcut/state";
import { canReadOtherApps } from "./access";

function memorySettings() {
  const values = new Map<string, string>();
  return {
    values,
    read: (key: string) => values.get(key) ?? null,
    write: (key: string, value: string) => values.set(key, value),
  };
}

beforeEach(() => {
  electron.trusted = false;
  electron.prompts = 0;
  electron.opened = [];
});

describe("canReadOtherApps", () => {
  it("answers at once when Rome may read other apps", () => {
    electron.trusted = true;
    const settings = memorySettings();
    expect(canReadOtherApps(settings)).toBe(true);
    expect(electron.prompts).toBe(0);
    expect(settings.values.size).toBe(0);
  });

  it("asks macOS the first time, then opens System Settings", () => {
    const settings = memorySettings();
    expect(canReadOtherApps(settings)).toBe(false);
    expect(electron.prompts).toBe(1);
    expect(settings.values.get(SHARE_SELECTION_REQUESTED_KEY)).toBe("true");
    expect(electron.opened).toEqual([]);

    expect(canReadOtherApps(settings)).toBe(false);
    expect(electron.prompts).toBe(1);
    expect(electron.opened).toEqual([
      "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    ]);
  });
});

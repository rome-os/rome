import { describe, expect, it } from "@rstest/core";
import {
  acceleratorFor,
  acceleratorLabel,
  POINT_CHAT_DEFAULT,
  POINT_CHAT_KEY,
  QUICK_START_DEFAULT,
  QUICK_START_KEY,
  readPointChatShortcut,
  readQuickStartShortcut,
} from "./state";

const press = (
  code: string,
  mods: Partial<Record<"meta" | "ctrl" | "alt" | "shift", boolean>>,
) => ({
  code,
  meta: false,
  ctrl: false,
  alt: false,
  shift: false,
  ...mods,
});

function settingsWith(value: string | null) {
  return { read: (key: string) => (key === QUICK_START_KEY ? value : null), write: () => {} };
}

describe("acceleratorFor", () => {
  it("names the key by its place on the keyboard, modifiers in macOS order", () => {
    expect(acceleratorFor(press("Space", { alt: true }))).toBe("Alt+Space");
    expect(acceleratorFor(press("KeyK", { meta: true, shift: true, ctrl: true }))).toBe(
      "Control+Shift+Command+K",
    );
    expect(acceleratorFor(press("Digit2", { ctrl: true, alt: true }))).toBe("Control+Alt+2");
    expect(acceleratorFor(press("F5", { meta: true }))).toBe("Command+F5");
    expect(acceleratorFor(press("Enter", { alt: true }))).toBe("Alt+Return");
  });

  it("takes ⌘ alone or with ⇧, and a function key alone", () => {
    expect(acceleratorFor(press("KeyK", { meta: true }))).toBe("Command+K");
    expect(acceleratorFor(press("KeyK", { meta: true, shift: true }))).toBe("Shift+Command+K");
    expect(acceleratorFor(press("KeyK", { meta: true, alt: true }))).toBe("Alt+Command+K");
    expect(acceleratorFor(press("F13", {}))).toBe("F13");
  });

  it("refuses a key without ⌘, ⌃ or ⌥, ⇧ alone, and a modifier alone", () => {
    expect(acceleratorFor(press("KeyA", {}))).toBeNull();
    // ⇧ alone types capitals.
    expect(acceleratorFor(press("KeyA", { shift: true }))).toBeNull();
    expect(acceleratorFor(press("AltLeft", { alt: true }))).toBeNull();
    expect(acceleratorFor(press("NumpadEnter", { meta: true, alt: true }))).toBeNull();
  });
});

describe("acceleratorLabel", () => {
  it("prints the key as macOS does", () => {
    expect(acceleratorLabel("Alt+Space")).toBe("⌥Space");
    expect(acceleratorLabel("Control+Shift+Command+K")).toBe("⌃⇧⌘K");
    expect(acceleratorLabel("Command+Up")).toBe("⌘↑");
  });
});

describe("readQuickStartShortcut", () => {
  it("is ⌥Space until the user picks a key", () => {
    expect(readQuickStartShortcut(settingsWith(null))).toBe(QUICK_START_DEFAULT);
    expect(QUICK_START_DEFAULT).toBe("Alt+Space");
  });

  it("reads the user's key, and an empty one as off", () => {
    expect(readQuickStartShortcut(settingsWith("Command+Shift+K"))).toBe("Command+Shift+K");
    expect(readQuickStartShortcut(settingsWith(""))).toBeNull();
  });

  it("reads anything it could not have saved as the default", () => {
    expect(readQuickStartShortcut(settingsWith("K"))).toBe(QUICK_START_DEFAULT);
    expect(readQuickStartShortcut(settingsWith("Shift+K"))).toBe(QUICK_START_DEFAULT);
    expect(readQuickStartShortcut(settingsWith("Hyper+K"))).toBe(QUICK_START_DEFAULT);
    expect(readQuickStartShortcut(settingsWith("Command+K"))).toBe("Command+K");
    expect(readQuickStartShortcut(settingsWith("F13"))).toBe("F13");
    // ⌥D is the share shortcut's.
    expect(readQuickStartShortcut(settingsWith("Alt+D"))).toBe(QUICK_START_DEFAULT);
  });
});

describe("readPointChatShortcut", () => {
  const both = (quickStart: string | null, pointChat: string | null) => ({
    read: (key: string) =>
      key === QUICK_START_KEY ? quickStart : key === POINT_CHAT_KEY ? pointChat : null,
    write: () => {},
  });

  it("is ⌥⇧Space until the user picks a key, and reads an empty one as off", () => {
    expect(POINT_CHAT_DEFAULT).toBe("Alt+Shift+Space");
    expect(readPointChatShortcut(both(null, null))).toBe(POINT_CHAT_DEFAULT);
    expect(readPointChatShortcut(both(null, "Control+Alt+P"))).toBe("Control+Alt+P");
    expect(readPointChatShortcut(both(null, ""))).toBeNull();
    expect(readPointChatShortcut(both(null, "Alt+D"))).toBe(POINT_CHAT_DEFAULT);
  });

  it("has no key while the quick start key is ⌥⇧Space, which quick start keeps", () => {
    const settings = both("Alt+Shift+Space", null);
    expect(readQuickStartShortcut(settings)).toBe("Alt+Shift+Space");
    expect(readPointChatShortcut(settings)).toBeNull();
  });
});

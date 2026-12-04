import { describe, expect, it } from "@rstest/core";
import {
  acceleratorFor,
  acceleratorLabel,
  QUICK_PANEL_HEIGHT,
  QUICK_START_DEFAULT,
  QUICK_START_KEY,
  quickPanelBounds,
  quickPanelHeight,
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

  it("refuses a key no app could share, and a modifier alone", () => {
    expect(acceleratorFor(press("KeyA", {}))).toBeNull();
    expect(acceleratorFor(press("KeyA", { shift: true }))).toBeNull();
    expect(acceleratorFor(press("AltLeft", { alt: true }))).toBeNull();
    expect(acceleratorFor(press("NumpadEnter", { meta: true }))).toBeNull();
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
  });
});

describe("quickPanelBounds", () => {
  const workArea = { x: 1440, y: 25, width: 1920, height: 1055 };

  it("opens centred on the display, a fifth of the way down", () => {
    expect(quickPanelBounds(workArea, 96)).toEqual({ x: 2080, y: 236, width: 640, height: 96 });
  });

  it("never opens wider than the display", () => {
    expect(quickPanelBounds({ x: 0, y: 0, width: 500, height: 800 }, 96).width).toBe(500);
  });

  it("keeps the height the page asks for within its limits", () => {
    expect(quickPanelHeight(10)).toBe(QUICK_PANEL_HEIGHT.min);
    expect(quickPanelHeight(9000)).toBe(QUICK_PANEL_HEIGHT.max);
    expect(quickPanelHeight(Number.NaN)).toBe(QUICK_PANEL_HEIGHT.min);
    expect(quickPanelHeight(180.4)).toBe(180);
  });
});

import type { SettingsAccess } from "../app-shims/store";

/** The settings key holding the quick start key: an accelerator, or "" when the user turned it off. */
export const QUICK_START_KEY = "quickStart.shortcut";
/** The key until the user picks another, in Electron's accelerator syntax. */
export const QUICK_START_DEFAULT = "Alt+Space";

/** The page the box loads, on the Rome the app has open. */
export const QUICK_START_PATH = "/quick";

/** The box's width, and the heights its page may ask for, in points. */
export const QUICK_PANEL_WIDTH = 640;
export const QUICK_PANEL_HEIGHT = { min: 72, max: 480 } as const;

/** A key the user pressed in Settings to choose the quick start key. */
export interface KeyPress {
  /** `KeyboardEvent.code`, which names the key whatever the keyboard layout and ⌥ type. */
  code: string;
  meta: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

/** Modifiers in the order macOS prints them, with their accelerator names. */
const MODIFIERS = [
  { name: "Control", glyph: "⌃", of: (p: KeyPress) => p.ctrl },
  { name: "Alt", glyph: "⌥", of: (p: KeyPress) => p.alt },
  { name: "Shift", glyph: "⇧", of: (p: KeyPress) => p.shift },
  { name: "Command", glyph: "⌘", of: (p: KeyPress) => p.meta },
] as const;

const NAMED_KEYS: Record<string, { name: string; glyph: string }> = {
  Space: { name: "Space", glyph: "Space" },
  Enter: { name: "Return", glyph: "↩" },
  Tab: { name: "Tab", glyph: "⇥" },
  Backspace: { name: "Backspace", glyph: "⌫" },
  Delete: { name: "Delete", glyph: "⌦" },
  ArrowUp: { name: "Up", glyph: "↑" },
  ArrowDown: { name: "Down", glyph: "↓" },
  ArrowLeft: { name: "Left", glyph: "←" },
  ArrowRight: { name: "Right", glyph: "→" },
  Minus: { name: "-", glyph: "-" },
  Equal: { name: "=", glyph: "=" },
  BracketLeft: { name: "[", glyph: "[" },
  BracketRight: { name: "]", glyph: "]" },
  Backslash: { name: "\\", glyph: "\\" },
  Semicolon: { name: ";", glyph: ";" },
  Quote: { name: "'", glyph: "'" },
  Comma: { name: ",", glyph: "," },
  Period: { name: ".", glyph: "." },
  Slash: { name: "/", glyph: "/" },
  Backquote: { name: "`", glyph: "`" },
};

/** The accelerator name of the key `code` names, or null for a key the box can't use. */
function keyName(code: string): string | null {
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) return letter[1];
  const digit = /^Digit([0-9])$/.exec(code);
  if (digit) return digit[1];
  if (/^F([1-9]|1[0-9]|20)$/.test(code)) return code;
  return NAMED_KEYS[code]?.name ?? null;
}

/**
 * The accelerator for a key pressed in Settings, or null when it can't be one:
 * a key with no ⌘, ⌃ or ⌥ would take that key from every app, and a modifier
 * alone is not a key.
 */
export function acceleratorFor(press: KeyPress): string | null {
  const key = keyName(press.code);
  if (!key || !(press.meta || press.ctrl || press.alt)) return null;
  return [...MODIFIERS.filter((m) => m.of(press)).map((m) => m.name), key].join("+");
}

/** Whether `value` is an accelerator `acceleratorFor` could have made. */
function isAccelerator(value: string): boolean {
  const parts = value.split("+");
  const key = parts.pop();
  if (!key || parts.length === 0) return false;
  const names: string[] = MODIFIERS.map((m) => m.name);
  if (!parts.every((part) => names.includes(part))) return false;
  if (!parts.some((part) => part !== "Shift")) return false;
  return (
    /^[A-Z0-9]$/.test(key) ||
    /^F([1-9]|1[0-9]|20)$/.test(key) ||
    Object.values(NAMED_KEYS).some((named) => named.name === key)
  );
}

/** `accelerator` as macOS prints it, such as ⌥Space. */
export function acceleratorLabel(accelerator: string): string {
  const parts = accelerator.split("+");
  const key = parts.pop() ?? "";
  const glyphs = MODIFIERS.filter((m) => parts.includes(m.name)).map((m) => m.glyph);
  const named = Object.values(NAMED_KEYS).find((n) => n.name === key);
  return `${glyphs.join("")}${named?.glyph ?? key}`;
}

/** The saved key: the default until the user picks one, null when they turned it off. */
export function readQuickStartShortcut(settings: SettingsAccess): string | null {
  const raw = settings.read(QUICK_START_KEY);
  if (raw === null) return QUICK_START_DEFAULT;
  if (raw === "") return null;
  return isAccelerator(raw) ? raw : QUICK_START_DEFAULT;
}

/** A height the page asked for, within the limits. */
export function quickPanelHeight(height: number): number {
  if (!Number.isFinite(height)) return QUICK_PANEL_HEIGHT.min;
  return Math.round(Math.min(QUICK_PANEL_HEIGHT.max, Math.max(QUICK_PANEL_HEIGHT.min, height)));
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Where the box opens: centred across the display the pointer is on, a fifth
 * of the way down, where Spotlight opens, so the list it grows has room below.
 */
export function quickPanelBounds(workArea: Rect, height: number): Rect {
  const width = Math.min(QUICK_PANEL_WIDTH, workArea.width);
  return {
    x: Math.round(workArea.x + (workArea.width - width) / 2),
    y: Math.round(workArea.y + workArea.height / 5),
    width,
    height: quickPanelHeight(height),
  };
}

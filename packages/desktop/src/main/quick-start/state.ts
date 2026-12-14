import type { SettingsAccess } from "../app-shims/store";
import { SHARE_SHORTCUT_ACCELERATOR } from "../share-shortcut/state";

/** The settings key holding the quick start key: an accelerator, or "" when the user turned it off. */
export const QUICK_START_KEY = "quickStart.shortcut";
/** The key until the user picks another, in Electron's accelerator syntax. */
export const QUICK_START_DEFAULT = "Alt+Space";

/** The settings key holding the Point and Chat key, as `QUICK_START_KEY` holds its. */
export const POINT_CHAT_KEY = "pointChat.shortcut";
export const POINT_CHAT_DEFAULT = "Alt+Shift+Space";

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
  if (isFunctionKey(code)) return code;
  return NAMED_KEYS[code]?.name ?? null;
}

/** Whether `key` is a function key, which may stand alone: no app types with one. */
function isFunctionKey(key: string): boolean {
  return /^F([1-9]|1[0-9]|20)$/.test(key);
}

/**
 * Whether these modifiers may hold a key for every app: ⌘, ⌃ or ⌥, with ⇧ or
 * without. ⇧ alone may not, since it types capitals.
 */
function modifiersFit(mods: { meta: boolean; ctrl: boolean; alt: boolean }) {
  return mods.meta || mods.ctrl || mods.alt;
}

/**
 * The accelerator for a key pressed while Settings records, or null when it
 * can't be one: see `modifiersFit`. A function key needs no modifier, and a
 * modifier alone is not a key.
 */
export function acceleratorFor(press: KeyPress): string | null {
  const key = keyName(press.code);
  if (!key || !(isFunctionKey(key) || modifiersFit(press))) return null;
  return [...MODIFIERS.filter((m) => m.of(press)).map((m) => m.name), key].join("+");
}

/** Whether `value` is an accelerator `acceleratorFor` could have made. */
function isAccelerator(value: string): boolean {
  const parts = value.split("+");
  const key = parts.pop();
  if (!key) return false;
  const names: string[] = MODIFIERS.map((m) => m.name);
  if (!parts.every((part) => names.includes(part))) return false;
  const known =
    /^[A-Z0-9]$/.test(key) ||
    isFunctionKey(key) ||
    Object.values(NAMED_KEYS).some((named) => named.name === key);
  const mods = {
    meta: parts.includes("Command"),
    ctrl: parts.includes("Control"),
    alt: parts.includes("Alt"),
    shift: parts.includes("Shift"),
  };
  return known && (isFunctionKey(key) || modifiersFit(mods));
}

/** `accelerator` as macOS prints it, such as ⌥Space. */
export function acceleratorLabel(accelerator: string): string {
  const parts = accelerator.split("+");
  const key = parts.pop() ?? "";
  const glyphs = MODIFIERS.filter((m) => parts.includes(m.name)).map((m) => m.glyph);
  const named = Object.values(NAMED_KEYS).find((n) => n.name === key);
  return `${glyphs.join("")}${named?.glyph ?? key}`;
}

/** The accelerator the user saved under `key`, or null when they saved none or turned it off. */
function saved(settings: SettingsAccess, key: string): string | null {
  const raw = settings.read(key);
  return raw && isAccelerator(raw) ? raw : null;
}

/**
 * The key saved under `key`: the default until the user picks one, null when
 * they turned it off or when another of Rome's keys has it.
 */
function readShortcut(
  settings: SettingsAccess,
  key: string,
  fallback: string,
  taken: readonly (string | null)[],
): string | null {
  const raw = settings.read(key);
  if (raw === "") return null;
  const chosen = raw !== null && isAccelerator(raw) && !taken.includes(raw) ? raw : fallback;
  return taken.includes(chosen) ? null : chosen;
}

/** The quick start key: ⌥Space until the user picks one, null when they turned it off. */
export function readQuickStartShortcut(settings: SettingsAccess): string | null {
  return readShortcut(settings, QUICK_START_KEY, QUICK_START_DEFAULT, [
    SHARE_SHORTCUT_ACCELERATOR,
    saved(settings, POINT_CHAT_KEY),
  ]);
}

/**
 * The Point and Chat key: ⌥⇧Space until the user picks one, null when they
 * turned it off. A quick start key set to ⌥⇧Space keeps it, and Point and
 * Chat then has no key until the user picks another.
 */
export function readPointChatShortcut(settings: SettingsAccess): string | null {
  return readShortcut(settings, POINT_CHAT_KEY, POINT_CHAT_DEFAULT, [
    SHARE_SHORTCUT_ACCELERATOR,
    readQuickStartShortcut(settings),
  ]);
}

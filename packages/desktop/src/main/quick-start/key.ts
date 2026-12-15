import { app, globalShortcut } from "electron";
import type { SettingsAccess } from "../app-shims/store";
import { createLogger } from "../logger";
import { acceleratorFor, acceleratorLabel, type KeyPress } from "./state";

const log = createLogger("quick-start");

/** Keys that only modify another: holding one is not a key yet. */
const MODIFIER_KEYS = new Set(["Meta", "Control", "Alt", "Shift", "CapsLock", "Fn"]);

/** Why the key Settings asked for, or the saved one, does not work. */
type ShortcutProblem =
  | null
  | { reason: "invalid" }
  | { reason: "reserved"; label: string }
  | { reason: "taken"; label: string };

/** One of Rome's keys as Settings and the tray show it. */
export interface ShortcutState {
  /** The accelerator, or null when the user turned the key off. */
  accelerator: string | null;
  /** The key as macOS prints it, such as ⌥Space; null when off. */
  label: string | null;
  /** False when another app holds the key, so pressing it does nothing. */
  registered: boolean;
  /** True while Settings waits for a new key. */
  recording: boolean;
  /** The last key refused while recording, else the saved key when another app holds it. */
  problem: ShortcutProblem;
}

/** The part of a page's WebContents the recorder listens to. Injected in tests. */
export type RecorderContents = Pick<Electron.WebContents, "on" | "removeListener" | "isDestroyed">;

/** A global key the user can change or turn off in Settings. */
export interface ShortcutKey {
  shortcut(): ShortcutState;
  /** Makes `accelerator` the key, or turns the key off with null. Throws, keeping the old key, when another app holds it. */
  setShortcut(accelerator: string | null): ShortcutState;
  /**
   * Takes the next key pressed in `contents` as the new key, before the page
   * or the menu sees it. Rome's other keys pause meanwhile. A key that can't
   * be used is refused with the reason, and recording goes on. Esc ends it,
   * Delete turns the key off. Recording also ends when the page goes away.
   */
  record(contents: RecorderContents): void;
  /** Ends recording, keeping the old key. */
  stopRecording(): void;
  /** Lets the key go while another of Rome's keys records, and holds it again after. */
  setPaused(paused: boolean): void;
  /** Holds the saved key again, for when another key gave it up. Does nothing while paused or recording. */
  refresh(): void;
  /** Calls `listener` whenever what `shortcut()` returns changes. */
  onChange(listener: () => void): () => void;
}

export interface ShortcutKeyOptions {
  /** The settings key holding the key: an accelerator, or "" when the user turned it off. */
  settingsKey: string;
  /** The key now: the saved one, else the default; null when off. */
  read(): string | null;
  /** Keys Rome holds for something else, which this one can't take. */
  reserved(): readonly (string | null)[];
  onPress(): void;
  /** Pauses Rome's other global keys while Settings records, so a press of one reaches the recorder. */
  pauseOtherKeys?: (paused: boolean) => void;
  /** What the key does, for the log. */
  name: string;
}

export function createShortcutKey(
  settings: SettingsAccess,
  options: ShortcutKeyOptions,
): ShortcutKey {
  let registered: string | null = null;
  // The page recording a new key, and how to stop listening to it.
  let recorder: { detach: () => void } | null = null;
  let refused: ShortcutProblem = null;
  let paused = false;
  const listeners = new Set<() => void>();

  const shortcut = (): ShortcutState => {
    const accelerator = options.read();
    const label = accelerator ? acceleratorLabel(accelerator) : null;
    const recording = recorder !== null;
    // Paused while recording, which is not another app holding it.
    const held = accelerator !== null && (recording || paused || registered === accelerator);
    return {
      accelerator,
      label,
      registered: held,
      recording,
      problem: refused ?? (label && !held ? { reason: "taken", label } : null),
    };
  };

  const notify = (): void => {
    for (const listener of listeners) listener();
  };

  const register = (accelerator: string | null): boolean => {
    if (registered) {
      globalShortcut.unregister(registered);
      registered = null;
    }
    if (!accelerator) return true;
    let ok = false;
    try {
      ok = globalShortcut.register(accelerator, options.onPress);
    } catch (err) {
      log.warn(`Could not register ${accelerator} (${String(err)})`);
    }
    if (ok) registered = accelerator;
    return ok;
  };

  /** Rome's keys off while Settings records, so their presses reach it; back on after. */
  const pause = (pausing: boolean): void => {
    register(pausing ? null : options.read());
    options.pauseOtherKeys?.(pausing);
  };

  const stopRecording = (): void => {
    if (!recorder) return;
    recorder.detach();
    recorder = null;
    // A refusal answers a key pressed while recording, so it goes with it.
    refused = null;
    pause(false);
    notify();
  };

  /** A key pressed while recording: saved when it can be the key, else refused with the reason. */
  const tryKey = (press: KeyPress): void => {
    const accelerator = acceleratorFor(press);
    if (!accelerator) {
      refused = { reason: "invalid" };
    } else if (options.reserved().includes(accelerator)) {
      refused = { reason: "reserved", label: acceleratorLabel(accelerator) };
    } else if (!register(accelerator)) {
      refused = { reason: "taken", label: acceleratorLabel(accelerator) };
    } else {
      // Held now; stopping registers it again from the saved value.
      refused = null;
      settings.write(options.settingsKey, accelerator);
      stopRecording();
      return;
    }
    notify();
  };

  const record = (contents: RecorderContents): void => {
    if (recorder) stopRecording();
    refused = null;
    const onInput = (event: Electron.Event, input: Electron.Input): void => {
      if (input.type !== "keyDown") return;
      const plain = !input.meta && !input.control && !input.alt && !input.shift;
      // Tab moves on, as in any field, and recording ends with the focus.
      if (plain && input.key === "Tab") {
        stopRecording();
        return;
      }
      // Nothing reaches the page or the menu while recording: Esc would close
      // Settings, and ⌘W the window.
      event.preventDefault();
      if (input.isAutoRepeat || MODIFIER_KEYS.has(input.key)) return;
      if (plain && input.key === "Escape") {
        stopRecording();
      } else if (plain && (input.key === "Backspace" || input.key === "Delete")) {
        refused = null;
        settings.write(options.settingsKey, "");
        stopRecording();
      } else {
        tryKey({
          code: input.code,
          meta: input.meta,
          ctrl: input.control,
          alt: input.alt,
          shift: input.shift,
        });
      }
    };
    // The page went away: a reload, a crash, or the window closed.
    const onGone = (): void => stopRecording();
    contents.on("before-input-event", onInput);
    contents.on("did-navigate", onGone);
    contents.on("render-process-gone", onGone);
    contents.on("destroyed", onGone);
    recorder = {
      detach: () => {
        if (contents.isDestroyed()) return;
        contents.removeListener("before-input-event", onInput);
        contents.removeListener("did-navigate", onGone);
        contents.removeListener("render-process-gone", onGone);
        contents.removeListener("destroyed", onGone);
      },
    };
    pause(true);
    notify();
  };

  const initial = options.read();
  if (initial && !register(initial)) {
    log.warn(`${acceleratorLabel(initial)} is used by another app, so ${options.name} has no key`);
  }
  app.on("will-quit", () => register(null));

  return {
    shortcut,
    setShortcut: (accelerator) => {
      stopRecording();
      const previous = options.read();
      if (!register(accelerator)) {
        register(previous);
        throw new Error(
          `${accelerator ? acceleratorLabel(accelerator) : ""} is used by another app.`,
        );
      }
      refused = null;
      settings.write(options.settingsKey, accelerator ?? "");
      notify();
      return shortcut();
    },
    record,
    stopRecording,
    setPaused: (pausing) => {
      paused = pausing;
      register(pausing ? null : options.read());
    },
    refresh: () => {
      if (paused || recorder) return;
      const accelerator = options.read();
      if (accelerator === registered) return;
      register(accelerator);
      notify();
    },
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

import { type ChildProcessWithoutNullStreams, spawn } from "child_process";
import { createInterface } from "readline";
import { app, globalShortcut } from "electron";
import type { SettingsAccess } from "../app-shims/store";
import type { DesktopLocale } from "../locale";
import { createLogger } from "../logger";
import { chatPathFor } from "../notifications";
import { createSender, loadChats, type QuickChat, type RomeFetch, RomeRequestError } from "./chats";
import {
  acceleratorFor,
  acceleratorLabel,
  type KeyPress,
  QUICK_START_KEY,
  RESERVED_ACCELERATORS,
  readQuickStartShortcut,
} from "./state";
import { quickStartStrings } from "./strings";

const log = createLogger("quick-start");

/** Keys that only modify another: holding one is not a key yet. */
const MODIFIER_KEYS = new Set(["Meta", "Control", "Alt", "Shift", "CapsLock", "Fn"]);

/** Why the key Settings asked for, or the saved one, does not work. */
export type QuickStartProblem =
  | null
  | { reason: "invalid" }
  | { reason: "reserved"; label: string }
  | { reason: "taken"; label: string };

/** The quick start key as Settings and the tray show it. */
export interface QuickStartShortcut {
  /** The accelerator, or null when the user turned the key off. */
  accelerator: string | null;
  /** The key as macOS prints it, such as ⌥Space; null when off. */
  label: string | null;
  /** False when another app holds the key, so pressing it does nothing. */
  registered: boolean;
  /** True while Settings waits for a new key. */
  recording: boolean;
  /** The last key refused while recording, else the saved key when another app holds it. */
  problem: QuickStartProblem;
}

/** The part of a page's WebContents the recorder listens to. Injected in tests. */
export type RecorderContents = Pick<Electron.WebContents, "on" | "removeListener" | "isDestroyed">;

export interface QuickStart {
  shortcut(): QuickStartShortcut;
  /** Makes `accelerator` the key, or turns the key off with null. Throws, keeping the old key, when another app holds it. */
  setShortcut(accelerator: string | null): QuickStartShortcut;
  /**
   * Takes the next key pressed in `contents` as the new key, before the page
   * or the menu sees it. Rome's own keys pause meanwhile. A key that can't be
   * used is refused with the reason, and recording goes on. Esc ends it,
   * Delete turns the key off. Recording also ends when the page goes away.
   */
  record(contents: RecorderContents): void;
  /** Ends recording, keeping the old key. */
  stopRecording(): void;
  /** Opens the box, or hides it when it shows. */
  toggle(): void;
  /** Calls `listener` whenever what `shortcut()` returns changes. */
  onChange(listener: () => void): () => void;
}

/** The part of the helper process this module uses. Injected in tests. */
export type QuickStartHelper = Pick<
  ChildProcessWithoutNullStreams,
  "stdin" | "stdout" | "on" | "kill"
>;

export interface QuickStartDeps {
  /** The origin of the Rome the app has open, or null while it has none. */
  origin(): string | null;
  /** Whether that Rome is reachable now. */
  isReady(): boolean;
  /** Shows the main window, for a press while the Rome needs the user. */
  showMainWindow(): Promise<void>;
  /** Shows the main window on `path` of the open Rome. */
  openChat(path: string): Promise<void>;
  /** A fetch carrying the open Rome's session. */
  fetch: RomeFetch;
  /** The app's language, for what the box says. */
  locale(): DesktopLocale;
  /** The helper binary; null where it was not built, and the key then only shows the main window. */
  helperPath: string | null;
  /** The Rome mark the box shows; null leaves it out. */
  logoPath?: string | null;
  spawnHelper?: (path: string) => QuickStartHelper;
  /** Pauses Rome's other global keys while Settings records, so a press of one reaches the recorder. */
  pauseOtherKeys?: (paused: boolean) => void;
}

/** What the helper reports, one JSON object per line (swift/QuickStartPanel.swift). */
type HelperMessage =
  | { type: "ready" }
  | { type: "visible"; visible: boolean }
  | { type: "send"; chatId: string; main: boolean; text: string };

/**
 * The quick start box: a key that opens a small native box over any app for
 * one message to the person's Concierge, then opens that chat in the main
 * window. A Swift helper draws the box. This side owns the key, loads the
 * chats, and sends the message with the Rome session the main window uses.
 */
export function setupQuickStart(settings: SettingsAccess, deps: QuickStartDeps): QuickStart {
  let registered: string | null = null;
  // The page recording a new key, and how to stop listening to it.
  let recorder: { detach: () => void } | null = null;
  let refused: QuickStartProblem = null;
  const listeners = new Set<() => void>();
  let helper: QuickStartHelper | null = null;
  let visible = false;
  // The last list, so the box opens at once while a fresh one loads.
  let chats: QuickChat[] = [];
  const send = createSender(deps.fetch);

  const current = (): string | null => readQuickStartShortcut(settings);

  const shortcut = (): QuickStartShortcut => {
    const accelerator = current();
    const label = accelerator ? acceleratorLabel(accelerator) : null;
    const recording = recorder !== null;
    // Paused while recording, which is not another app holding it.
    const held = accelerator !== null && (recording || registered === accelerator);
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

  const write = (message: Record<string, unknown>): void => {
    helper?.stdin.write(`${JSON.stringify(message)}\n`);
  };

  /** Signed out of the Rome: hide the box and show the main window, where the user signs in. */
  const needsUser = (): void => {
    write({ type: "hide" });
    void deps.showMainWindow();
  };

  const onSend = async (message: Extract<HelperMessage, { type: "send" }>): Promise<void> => {
    const origin = deps.origin();
    const strings = quickStartStrings[deps.locale()];
    try {
      if (!origin) throw new Error("No Rome is open.");
      let chatId = message.chatId;
      if (message.main) {
        chatId = chats.find((chat) => chat.main)?.id ?? "";
        if (!chatId) {
          chats = await loadChats(deps.fetch, origin);
          chatId = chats.find((chat) => chat.main)?.id ?? "";
        }
      }
      if (!chatId) throw new Error("The main chat is not there.");
      await send(origin, chatId, message.text);
      write({ type: "result", ok: true });
      const chatPath = message.main ? chatPathFor(undefined) : chatPathFor(chatId);
      if (chatPath) await deps.openChat(chatPath);
    } catch (err) {
      if (err instanceof RomeRequestError && err.signedOut) {
        write({ type: "result", ok: false, message: strings.failed });
        needsUser();
        return;
      }
      log.warn(`A quick start message was not sent (${String(err)})`);
      write({ type: "result", ok: false, message: strings.failed });
    }
  };

  const onLine = (line: string): void => {
    let message: HelperMessage;
    try {
      message = JSON.parse(line) as HelperMessage;
    } catch {
      return;
    }
    if (message.type === "visible") visible = message.visible === true;
    else if (message.type === "send" && typeof message.text === "string") void onSend(message);
  };

  const ensureHelper = (): QuickStartHelper | null => {
    if (helper) return helper;
    if (!deps.helperPath) return null;
    let started: QuickStartHelper;
    try {
      // stderr is not read, so it is not a pipe: AppKit's logs could fill one
      // and stop the helper.
      started = (
        deps.spawnHelper ??
        ((path) =>
          spawn(path, [], {
            stdio: ["pipe", "pipe", "ignore"],
          }) as unknown as QuickStartHelper)
      )(deps.helperPath);
    } catch (err) {
      log.warn(`The quick start helper did not start (${String(err)})`);
      return null;
    }
    createInterface({ input: started.stdout }).on("line", onLine);
    // Started again on the next press.
    const forget = (): void => {
      if (helper === started) {
        helper = null;
        visible = false;
      }
    };
    started.on("exit", (code) => {
      forget();
      if (code) log.warn(`The quick start helper exited with ${code}`);
    });
    // A spawn that failed, such as a helper that can't run.
    started.on("error", (err) => {
      forget();
      log.warn(`The quick start helper failed (${String(err)})`);
    });
    // A write to a helper that has just died, before its exit arrives.
    started.stdin.on("error", (err) => {
      forget();
      started.kill();
      log.warn(`Could not write to the quick start helper (${String(err)})`);
    });
    helper = started;
    return started;
  };

  const show = (): void => {
    const origin = deps.origin();
    // Signed out, choosing a Rome, or not connected yet: the main window is
    // where the user can act on that. So is a build without the helper.
    if (!origin || !deps.isReady() || !ensureHelper()) {
      void deps.showMainWindow();
      return;
    }
    write({
      type: "show",
      chats,
      strings: quickStartStrings[deps.locale()],
      ...(deps.logoPath ? { logo: deps.logoPath } : {}),
    });
    visible = true;
    loadChats(deps.fetch, origin)
      .then((fresh) => {
        chats = fresh;
        write({ type: "chats", chats });
      })
      .catch((err: unknown) => {
        if (err instanceof RomeRequestError && err.signedOut) needsUser();
        else log.warn(`Could not load the chats for quick start (${String(err)})`);
      });
  };

  const toggle = (): void => {
    if (visible) write({ type: "hide" });
    else show();
  };

  const register = (accelerator: string | null): boolean => {
    if (registered) {
      globalShortcut.unregister(registered);
      registered = null;
    }
    if (!accelerator) return true;
    let ok = false;
    try {
      ok = globalShortcut.register(accelerator, toggle);
    } catch (err) {
      log.warn(`Could not register ${accelerator} (${String(err)})`);
    }
    if (ok) registered = accelerator;
    return ok;
  };

  /** Rome's keys off while Settings records, so their presses reach it; back on after. */
  const pause = (paused: boolean): void => {
    register(paused ? null : current());
    deps.pauseOtherKeys?.(paused);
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
    } else if (RESERVED_ACCELERATORS.includes(accelerator)) {
      refused = { reason: "reserved", label: acceleratorLabel(accelerator) };
    } else if (!register(accelerator)) {
      refused = { reason: "taken", label: acceleratorLabel(accelerator) };
    } else {
      // Held now; stopping registers it again from the saved value.
      refused = null;
      settings.write(QUICK_START_KEY, accelerator);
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
        settings.write(QUICK_START_KEY, "");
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

  const initial = current();
  if (initial && !register(initial)) {
    log.warn(`${acceleratorLabel(initial)} is used by another app, so quick start has no key`);
  }
  // Ready before the first press, so the box opens at once.
  ensureHelper();
  app.on("will-quit", () => {
    register(null);
    helper?.kill();
  });

  return {
    shortcut,
    setShortcut: (accelerator) => {
      stopRecording();
      const previous = current();
      if (!register(accelerator)) {
        register(previous);
        throw new Error(
          `${accelerator ? acceleratorLabel(accelerator) : ""} is used by another app.`,
        );
      }
      refused = null;
      settings.write(QUICK_START_KEY, accelerator ?? "");
      notify();
      return shortcut();
    },
    record,
    stopRecording,
    toggle,
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

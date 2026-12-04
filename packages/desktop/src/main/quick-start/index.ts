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

/** The quick start key as Settings and the tray show it. */
export interface QuickStartShortcut {
  /** The accelerator, or null when the user turned the key off. */
  accelerator: string | null;
  /** The key as macOS prints it, such as ⌥Space; null when off. */
  label: string | null;
  /** False when another app holds the key, so pressing it does nothing. */
  registered: boolean;
}

/** What a key pressed in Settings made of the quick start key. */
export interface QuickStartChange {
  shortcut: QuickStartShortcut;
  refused:
    | null
    | { reason: "needs-modifier" }
    | { reason: "reserved"; label: string }
    | { reason: "taken"; label: string };
}

export interface QuickStart {
  shortcut(): QuickStartShortcut;
  /** Makes `accelerator` the key, or turns the key off with null. Throws, keeping the old key, when another app holds it. */
  setShortcut(accelerator: string | null): QuickStartShortcut;
  /** Lets the key through to Settings while it records a new one. */
  setRecording(recording: boolean): void;
  /** Opens the box, or hides it when it shows. */
  toggle(): void;
  /** One consumer (the tray); a second call replaces the first. */
  onChange(callback: () => void): void;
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
  let recording = false;
  let changed: (() => void) | null = null;
  let helper: QuickStartHelper | null = null;
  let visible = false;
  // The last list, so the box opens at once while a fresh one loads.
  let chats: QuickChat[] = [];
  const send = createSender(deps.fetch);

  const current = (): string | null => readQuickStartShortcut(settings);

  const shortcut = (): QuickStartShortcut => {
    const accelerator = current();
    return {
      accelerator,
      label: accelerator ? acceleratorLabel(accelerator) : null,
      registered: accelerator !== null && registered === accelerator,
    };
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
      started = (deps.spawnHelper ?? ((path) => spawn(path, [], { stdio: "pipe" })))(
        deps.helperPath,
      );
    } catch (err) {
      log.warn(`The quick start helper did not start (${String(err)})`);
      return null;
    }
    createInterface({ input: started.stdout }).on("line", onLine);
    started.on("exit", (code) => {
      // Started again on the next press.
      if (helper === started) {
        helper = null;
        visible = false;
      }
      if (code) log.warn(`The quick start helper exited with ${code}`);
    });
    started.on("error", (err) => log.warn(`The quick start helper failed (${String(err)})`));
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
      recording = false;
      const previous = current();
      if (!register(accelerator)) {
        register(previous);
        throw new Error(
          `${accelerator ? acceleratorLabel(accelerator) : ""} is used by another app.`,
        );
      }
      settings.write(QUICK_START_KEY, accelerator ?? "");
      changed?.();
      return shortcut();
    },
    setRecording: (next) => {
      if (next === recording) return;
      recording = next;
      register(next ? null : current());
    },
    toggle,
    onChange: (callback) => {
      changed = callback;
    },
  };
}

/**
 * Applies a key pressed in Settings, or null to turn the key off. A key that
 * can't be used is refused with the reason, and the old key works again.
 */
export function changeQuickStartKey(box: QuickStart, press: KeyPress | null): QuickStartChange {
  const accelerator = press ? acceleratorFor(press) : null;
  if (press && !accelerator) {
    box.setRecording(false);
    return { shortcut: box.shortcut(), refused: { reason: "needs-modifier" } };
  }
  if (accelerator && RESERVED_ACCELERATORS.includes(accelerator)) {
    box.setRecording(false);
    return {
      shortcut: box.shortcut(),
      refused: { reason: "reserved", label: acceleratorLabel(accelerator) },
    };
  }
  try {
    return { shortcut: box.setShortcut(accelerator), refused: null };
  } catch {
    return {
      shortcut: box.shortcut(),
      refused: { reason: "taken", label: accelerator ? acceleratorLabel(accelerator) : "" },
    };
  }
}

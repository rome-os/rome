import { type ChildProcessWithoutNullStreams, spawn } from "child_process";
import { createInterface } from "readline";
import { app } from "electron";
import type { SettingsAccess } from "../app-shims/store";
import type { DesktopLocale } from "../locale";
import { createLogger } from "../logger";
import { chatPathFor } from "../notifications";
import { pickContextSchema, pickMessage } from "../point-chat/format";
import { SHARE_SHORTCUT_ACCELERATOR } from "../share-shortcut/state";
import { createSender, loadChats, type QuickChat, type RomeFetch, RomeRequestError } from "./chats";
import { createShortcutKey, type ShortcutKey } from "./key";
import {
  POINT_CHAT_KEY,
  QUICK_START_KEY,
  readPointChatShortcut,
  readQuickStartShortcut,
} from "./state";
import { quickStartStrings } from "./strings";

const log = createLogger("quick-start");

export type { RecorderContents, ShortcutKey, ShortcutState } from "./key";

/** The quick start box and Point and Chat, which share one helper and one box. */
export interface QuickStart extends Omit<ShortcutKey, "setPaused" | "refresh"> {
  /** Opens the box, or hides it when it shows. */
  toggle(): void;
  /** The Point and Chat key, which `togglePick` answers. */
  pointChat: ShortcutKey;
  /**
   * Starts Point and Chat over every display, or hides it when it shows. The
   * box then opens beside what the user picks, and the message carries it.
   */
  togglePick(): void;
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
  /**
   * Whether Rome may read other apps through Accessibility, which Point and
   * Chat needs. False after it showed the user how to allow it.
   */
  canPick(): boolean;
}

/** What the helper reports, one JSON object per line (swift/QuickStartPanel.swift). */
type HelperMessage =
  | { type: "ready" }
  | { type: "visible"; visible: boolean; pick?: boolean }
  | {
      type: "send";
      chatId: string;
      main: boolean;
      text: string;
      /** What the user picked, and a PNG of it in base64 when Rome may record the screen. */
      pick?: { context?: unknown; png?: string };
    };

/**
 * The quick start box: a key that opens a small native box over any app for
 * one message to the person's Concierge, then opens that chat in the main
 * window. Point and Chat opens the same box beside something the user picks
 * on the screen. A Swift helper draws the box and does the picking. This side
 * owns the keys, loads the chats, and sends the message with the Rome session
 * the main window uses.
 */
export function setupQuickStart(settings: SettingsAccess, deps: QuickStartDeps): QuickStart {
  let helper: QuickStartHelper | null = null;
  let visible = false;
  // Picking, or the box open beside a pick.
  let picking = false;
  // The last list, so the box opens at once while a fresh one loads.
  let chats: QuickChat[] = [];
  const send = createSender(deps.fetch);

  const write = (message: Record<string, unknown>): void => {
    helper?.stdin.write(`${JSON.stringify(message)}\n`);
  };

  /** Signed out of the Rome: hide the box and show the main window, where the user signs in. */
  const needsUser = (): void => {
    write({ type: "hide" });
    void deps.showMainWindow();
  };

  /** The message as sent: the text, with what the user picked after it and its picture attached. */
  const outgoing = (
    message: Extract<HelperMessage, { type: "send" }>,
  ): { text: string; files: File[] } => {
    const context = message.pick ? pickContextSchema.safeParse(message.pick.context) : null;
    if (!context?.success) return { text: message.text, files: [] };
    const png =
      typeof message.pick?.png === "string" ? Buffer.from(message.pick.png, "base64") : null;
    return {
      text: pickMessage(message.text, context.data),
      files: png?.length ? [new File([png], "pick.png", { type: "image/png" })] : [],
    };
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
      const { text, files } = outgoing(message);
      await send(origin, chatId, text, files);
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
    if (message.type === "visible") {
      visible = message.visible === true;
      picking = visible && message.pick === true;
    } else if (message.type === "send" && typeof message.text === "string") void onSend(message);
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
        picking = false;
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

  /** Opens the box, or with `pick` starts picking, after checking the Rome and the helper are there. */
  const open = (pick: boolean): void => {
    const origin = deps.origin();
    // Signed out, choosing a Rome, or not connected yet: the main window is
    // where the user can act on that. So is a build without the helper.
    if (!origin || !deps.isReady() || !ensureHelper()) {
      void deps.showMainWindow();
      return;
    }
    if (pick && !deps.canPick()) return;
    write({
      type: pick ? "pick" : "show",
      chats,
      strings: quickStartStrings[deps.locale()],
      ...(deps.logoPath ? { logo: deps.logoPath } : {}),
    });
    visible = true;
    picking = pick;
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
    else open(false);
  };

  // The plain box open turns into picking: the user pressed the other key.
  const togglePick = (): void => {
    if (visible && picking) write({ type: "hide" });
    else open(true);
  };

  // Each key pauses the other two while Settings records it, and can't take theirs.
  const quickStartKey: ShortcutKey = createShortcutKey(settings, {
    name: "quick start",
    settingsKey: QUICK_START_KEY,
    read: () => readQuickStartShortcut(settings),
    reserved: () => [SHARE_SHORTCUT_ACCELERATOR, readPointChatShortcut(settings)],
    onPress: toggle,
    pauseOtherKeys: (paused) => {
      pointChat.setPaused(paused);
      deps.pauseOtherKeys?.(paused);
    },
  });
  const pointChat: ShortcutKey = createShortcutKey(settings, {
    name: "Point and Chat",
    settingsKey: POINT_CHAT_KEY,
    read: () => readPointChatShortcut(settings),
    reserved: () => [SHARE_SHORTCUT_ACCELERATOR, readQuickStartShortcut(settings)],
    onPress: togglePick,
    pauseOtherKeys: (paused) => {
      quickStartKey.setPaused(paused);
      deps.pauseOtherKeys?.(paused);
    },
  });
  // Point and Chat has no key while quick start holds its default, so a new
  // quick start key can free it.
  quickStartKey.onChange(() => pointChat.refresh());

  // Ready before the first press, so the box opens at once.
  ensureHelper();
  app.on("will-quit", () => {
    helper?.kill();
  });

  return {
    shortcut: quickStartKey.shortcut,
    setShortcut: quickStartKey.setShortcut,
    record: quickStartKey.record,
    stopRecording: quickStartKey.stopRecording,
    onChange: quickStartKey.onChange,
    toggle,
    pointChat,
    togglePick,
  };
}

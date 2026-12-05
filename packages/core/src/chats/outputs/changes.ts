import { createLogger } from "../../logger.js";

const log = createLogger("chat-outputs");

/** Told that chat `chatId`'s outputs may have changed. */
export type ChatOutputsChangedListener = (chatId: string) => void;

export interface ChatOutputChangesDeps {
  /** The chats whose list holds what session `sessionId` makes (`ChatOutputsRepository.listingChatsOf`). */
  listingChatsOf: (sessionId: string) => readonly string[];
  /** How long one chat's later changes wait, to go out as one. */
  windowMs?: number;
}

/**
 * Tells the clients showing a chat's outputs when they may have changed, so
 * they read the list again instead of on a timer. A session's change reaches
 * every chat that lists it: its own, the chats it is a helper agent of, and
 * the Concierge chat it reports to. One chat hears of the first change at
 * once, then of any later ones in the next `windowMs` as one.
 * docs/domains/chats.md#outputs
 */
export class ChatOutputChanges {
  private listeners = new Map<string, Set<ChatOutputsChangedListener>>();
  /** The chats inside their window, and whether a change waits for its end. */
  private windows = new Map<string, { pending: boolean; timer: ReturnType<typeof setTimeout> }>();
  private readonly windowMs: number;

  constructor(private deps: ChatOutputChangesDeps) {
    this.windowMs = deps.windowMs ?? 1000;
  }

  /** Session `sessionId` recorded outputs, or finished reading back earlier ones. */
  notify(sessionId: string): void {
    // Nobody shows any chat's outputs: nothing to look up.
    if (this.listeners.size === 0) return;
    let chats: readonly string[];
    try {
      chats = this.deps.listingChatsOf(sessionId);
    } catch (error) {
      log.warn("could not find the chats listing a session's outputs", {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      chats = [sessionId];
    }
    for (const chatId of chats) this.changed(chatId);
  }

  /** Calls `listener` whenever chat `chatId`'s outputs may have changed, until unsubscribed. */
  subscribe(chatId: string, listener: ChatOutputsChangedListener): () => void {
    let set = this.listeners.get(chatId);
    if (!set) {
      set = new Set();
      this.listeners.set(chatId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(chatId);
      if (!current?.delete(listener) || current.size > 0) return;
      this.listeners.delete(chatId);
    };
  }

  private changed(chatId: string): void {
    // Nobody shows the chat's outputs: nothing to tell or hold back.
    if (!this.listeners.has(chatId)) return;
    const window = this.windows.get(chatId);
    if (window) {
      window.pending = true;
      return;
    }
    this.tell(chatId);
    this.open(chatId);
  }

  private open(chatId: string): void {
    const timer = setTimeout(() => {
      const window = this.windows.get(chatId);
      this.windows.delete(chatId);
      if (!window?.pending) return;
      this.tell(chatId);
      this.open(chatId);
    }, this.windowMs);
    timer.unref?.();
    this.windows.set(chatId, { pending: false, timer });
  }

  private tell(chatId: string): void {
    for (const listener of [...(this.listeners.get(chatId) ?? [])]) {
      try {
        listener(chatId);
      } catch (error) {
        log.warn("a chat outputs listener failed", {
          chatId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /** Stops every pending window: test seam. */
  dispose(): void {
    for (const { timer } of this.windows.values()) clearTimeout(timer);
    this.windows.clear();
  }
}

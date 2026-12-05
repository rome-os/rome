import { useCallback, useEffect, useRef } from "react";
import { type ArchiveSessionOptions, archiveSession } from "@/lib/chat-api";

/**
 * Fired whenever the set of webchat sessions changes — created, renamed, moved,
 * pinned/unpinned, archived/unarchived, deleted, or marked read. Listeners (the
 * sidebar list, the open chat's identity) refetch on it so every view reconciles
 * to server truth.
 *
 * Lives here (a plain lib module) rather than inside a UI shell so no consumer
 * has to import a component just to get the string.
 */
export const CHAT_SESSIONS_CHANGED_EVENT = "rome:chat-sessions-changed";

/**
 * Fired when a chat's live events came back after a drop. The chat reloads its
 * newest messages; a card on an older page it holds reads its own state again.
 */
export const CHAT_RECONNECTED_EVENT = "rome:chat-reconnected";

/** Broadcast that a chat's live events came back. */
export function emitChatReconnected(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(CHAT_RECONNECTED_EVENT));
}

/** Broadcast that the webchat session set changed. */
export function emitSessionsChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(CHAT_SESSIONS_CHANGED_EVENT));
}

/**
 * Subscribe to {@link CHAT_SESSIONS_CHANGED_EVENT} for the component's lifetime.
 * The listener is registered once; the latest `handler` is always invoked via a
 * ref, so callers may pass a fresh closure each render without re-subscribing or
 * needing to memoize it.
 */
export function useSessionsChanged(handler: () => void): void {
  const handlerRef = useRef(handler);
  useEffect(() => {
    handlerRef.current = handler;
  }, [handler]);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const listener = () => handlerRef.current();
    window.addEventListener(CHAT_SESSIONS_CHANGED_EVENT, listener);
    return () => window.removeEventListener(CHAT_SESSIONS_CHANGED_EVENT, listener);
  }, []);
}

/**
 * The single archive/unarchive mutation path: PATCH the session, then broadcast
 * {@link CHAT_SESSIONS_CHANGED_EVENT} so the sidebar and any open chat reconcile.
 * Callers keep their own optimistic UI. The returned function is stable across
 * renders and rejects if the PATCH fails (so callers can roll back).
 */
export function useArchiveSession(): (
  id: string,
  archived: boolean,
  options?: ArchiveSessionOptions,
) => Promise<void> {
  return useCallback(async (id: string, archived: boolean, options?: ArchiveSessionOptions) => {
    await archiveSession(id, archived, options);
    emitSessionsChanged();
  }, []);
}

import { useCallback, useEffect, useState } from "react";
import type { ChatMessage } from "@/lib/chat-types";
import { parseSSEEvents } from "@/lib/chat-sse";
import {
  openVisitorChat,
  openVisitorTurnStream,
  readVisitorChat,
  sendVisitorMessage,
  stopVisitorTurn,
} from "@/lib/visitor-chat-api";

/** The turn the chat follows; `seq` follows the same turn again after a dropped stream. */
interface Following {
  turnId: string;
  seq: number;
}

/** How long to wait before reading the chat again after a stream that dropped without an end. */
const RETRY_MS = 2_000;

/**
 * Reads a turn's stream until it ends. True when the server said the turn
 * ended, false when the stream was gone or dropped.
 */
async function followTurn(appId: string, turnId: string, signal: AbortSignal): Promise<boolean> {
  const response = await openVisitorTurnStream(appId, turnId, signal);
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    return false;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return false;
    buffer += decoder.decode(chunk.value, { stream: true });
    const boundary = buffer.lastIndexOf("\n\n");
    if (boundary < 0) continue;
    const events = parseSSEEvents(buffer.slice(0, boundary + 2));
    buffer = buffer.slice(boundary + 2);
    if (events.some((event) => event.event === "done" || event.event === "stream_error")) {
      await reader.cancel().catch(() => {});
      return true;
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });
}

/**
 * A visitor's chat with app `appId` (docs/domains/chats.md#visitor-chat):
 * its messages, the turn that runs, and sending and stopping. It reads the
 * chat when the turn ends, so a reply shows as a whole message, as the
 * Concierge's do.
 */
export function useVisitorChat(appId: string, enabled: boolean) {
  const [chatId, setChatId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[] | null>(null);
  const [following, setFollowing] = useState<Following | null>(null);
  const [failed, setFailed] = useState(false);

  /** Reads the chat, and answers the turn still running in it, if any. */
  const refresh = useCallback(async (): Promise<string | null> => {
    const transcript = await readVisitorChat(appId);
    setMessages(transcript.messages);
    return (
      transcript.turns.find((turn) => turn.status === "running")?.turnId ??
      transcript.turns[0]?.turnId ??
      null
    );
  }, [appId]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setFailed(false);
    openVisitorChat(appId)
      .then(async (chat) => {
        if (cancelled) return;
        setChatId(chat.chatId);
        const running = await refresh();
        if (!cancelled && running) setFollowing({ turnId: running, seq: 0 });
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [appId, enabled, refresh]);

  useEffect(() => {
    if (!following) return;
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      const ended = await followTurn(appId, following.turnId, signal).catch(() => false);
      if (signal.aborted) return;
      if (!ended) await sleep(RETRY_MS, signal);
      if (signal.aborted) return;
      const running = await refresh().catch(() => null);
      if (signal.aborted) return;
      setFollowing(running ? { turnId: running, seq: following.seq + 1 } : null);
    })();
    return () => controller.abort();
  }, [appId, following, refresh]);

  const send = useCallback(
    async (text: string, inputId: string, page: string) => {
      // Shown at once, as the dashboard shows a sent message; the chat's next
      // read replaces it with the stored one.
      const pending: ChatMessage = {
        id: inputId,
        sessionId: chatId ?? "",
        turnId: null,
        role: "user",
        content: JSON.stringify([{ type: "text", content: text }]),
        createdAt: new Date().toISOString(),
      };
      setMessages((current) => [...(current ?? []), pending]);
      try {
        const sent = await sendVisitorMessage(appId, {
          text,
          inputId,
          workspace: { apps: [{ appId, url: page }] },
        });
        if (sent.turnId) setFollowing({ turnId: sent.turnId, seq: 0 });
      } catch (error) {
        setMessages((current) => (current ?? []).filter((message) => message.id !== inputId));
        throw error;
      }
    },
    [appId, chatId],
  );

  const stop = useCallback(() => {
    if (following) void stopVisitorTurn(appId, following.turnId);
  }, [appId, following]);

  return {
    chatId,
    messages,
    runningTurnId: following?.turnId ?? null,
    failed,
    send,
    stop,
  };
}

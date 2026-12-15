import { useCallback, useEffect, useState } from "react";
import type { MessageWritingEvent } from "@rome/api-types/concierge";
import type { ChatMessage } from "@/lib/chat-types";
import { randomUUID } from "@/lib/random-uuid";
import {
  openVisitorChat,
  openVisitorChatEvents,
  readVisitorChat,
  sendVisitorMessage,
  stopVisitorTurn,
} from "@/lib/visitor-chat-api";

function parsed<T>(event: Event): T | null {
  try {
    return JSON.parse((event as MessageEvent<string>).data) as T;
  } catch {
    return null;
  }
}

/**
 * A visitor's chat with app `appId` (docs/domains/chats.md#visitor-chat), a
 * Concierge chat: its messages as they are said, the typing dots, reactions,
 * the turn that runs, and sending text, answering a card and stopping.
 */
export function useVisitorChat(appId: string, enabled: boolean) {
  const [chatId, setChatId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[] | null>(null);
  const [runningTurnId, setRunningTurnId] = useState<string | null>(null);
  const [writing, setWriting] = useState<MessageWritingEvent | null>(null);
  const [failed, setFailed] = useState(false);

  /** Reads the chat and the turn that runs in it. */
  const load = useCallback(async () => {
    const transcript = await readVisitorChat(appId);
    setMessages(transcript.messages);
    setRunningTurnId(
      transcript.turns.find((turn) => turn.status === "running")?.turnId ??
        transcript.turns[0]?.turnId ??
        null,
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
        await load();
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [appId, enabled, load]);

  // A message lands as it is said, as in a member's Concierge chat. A
  // reconnect reads the chat again, for what it said meanwhile.
  useEffect(() => {
    if (!enabled || !chatId) return;
    const source = openVisitorChatEvents(appId);
    const patch = (id: string, change: Partial<ChatMessage>) =>
      setMessages((current) =>
        current ? current.map((m) => (m.id === id ? { ...m, ...change } : m)) : current,
      );
    let opened = false;
    source.addEventListener("open", () => {
      if (opened) void load().catch(() => {});
      opened = true;
    });
    source.addEventListener("message_insert", (event) => {
      const message = parsed<ChatMessage>(event);
      if (!message) return;
      setMessages((current) => {
        const list = current ?? [];
        // The visitor's own message replaces the one shown when it was sent.
        return list.some((m) => m.id === message.id)
          ? list.map((m) => (m.id === message.id ? message : m))
          : [...list, message];
      });
    });
    source.addEventListener("message_writing", (event) => {
      setWriting(parsed<MessageWritingEvent>(event));
    });
    source.addEventListener("session_running", (event) => {
      const running = parsed<{ running: boolean }>(event)?.running;
      if (running === false) {
        setRunningTurnId(null);
        setWriting(null);
      } else if (running) {
        void load().catch(() => {});
      }
    });
    source.addEventListener("message_reaction", (event) => {
      const change = parsed<{ messageId: string; reaction: string | null }>(event);
      if (change) patch(change.messageId, { reaction: change.reaction });
    });
    source.addEventListener("message_status", (event) => {
      const change = parsed<{ messageId: string; status: ChatMessage["status"] }>(event);
      if (change) patch(change.messageId, { status: change.status ?? null });
    });
    source.addEventListener("chat_card_settled", () => void load().catch(() => {}));
    return () => source.close();
  }, [appId, chatId, enabled, load]);

  const post = useCallback(
    async (body: { text?: string; parts?: unknown[]; inputId: string }, page: string) => {
      const sent = await sendVisitorMessage(appId, {
        ...body,
        workspace: { apps: [{ appId, url: page }] },
      });
      if (sent.turnId) setRunningTurnId(sent.turnId);
    },
    [appId],
  );

  const send = useCallback(
    async (text: string, inputId: string, page: string) => {
      // Shown at once, as the dashboard shows a sent message; the stored one
      // replaces it when it arrives.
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
        await post({ text, inputId }, page);
      } catch (error) {
        setMessages((current) => (current ?? []).filter((message) => message.id !== inputId));
        throw error;
      }
    },
    [chatId, post],
  );

  /** Answers one of the chat's cards, as a member's chat does. */
  const answer = useCallback(
    (toolUseId: string, output: Record<string, unknown>, page: string) =>
      post(
        { parts: [{ type: "interaction_result", toolUseId, output }], inputId: randomUUID() },
        page,
      ),
    [post],
  );

  const stop = useCallback(() => {
    if (runningTurnId) void stopVisitorTurn(appId, runningTurnId);
  }, [appId, runningTurnId]);

  return { chatId, messages, runningTurnId, writing, failed, send, answer, stop };
}

// The line a voice conversation leaves in its chat: docs/domains/chats.md#status-line.

import { callTime } from "@rome/api-types/call-time";
import type { StatusLinePart } from "@rome/api-types/chat";

/** That a voice conversation took place, and how long. */
export function voiceCallLine(seconds: number): StatusLinePart {
  const time = callTime(seconds);
  return {
    type: "status_line",
    text: {
      en: `Voice conversation ${time}`,
      "zh-CN": `语音对话 ${time}`,
      "zh-TW": `語音對話 ${time}`,
    },
  };
}

/**
 * `messages` with every `voice_call` part, which this line was stored as
 * before `status_line`, read as the line. Other messages are handed back as
 * they are.
 */
export function withVoiceCallLines<T extends { content: string }>(messages: T[]): T[] {
  return messages.map((message) => {
    if (!message.content.includes('"voice_call"')) return message;
    let parts: unknown;
    try {
      parts = JSON.parse(message.content);
    } catch {
      return message;
    }
    if (!Array.isArray(parts)) return message;
    let changed = false;
    const next = parts.map((part: unknown) => {
      const call = part as { type?: unknown; seconds?: unknown } | null;
      if (call?.type !== "voice_call" || typeof call.seconds !== "number") return part;
      changed = true;
      return voiceCallLine(call.seconds);
    });
    return changed ? { ...message, content: JSON.stringify(next) } : message;
  });
}

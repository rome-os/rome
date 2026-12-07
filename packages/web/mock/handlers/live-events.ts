import { ws } from "msw";
import type { ChatMessage } from "@/lib/chat-types";

const liveEvents = ws.link(/\/ws\/events$/);

export function publishMockChatMessage(message: ChatMessage) {
  liveEvents.broadcast(
    JSON.stringify({
      type: "event",
      topic: `chat.session:${message.sessionId}`,
      event: "message_insert",
      data: message,
    }),
  );
}

export const liveEventsHandlers = [
  liveEvents.addEventListener("connection", ({ client }) => {
    client.addEventListener("message", (event) => {
      let message: { type?: unknown; topic?: unknown };
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (message.type === "subscribe" && typeof message.topic === "string") {
        client.send(JSON.stringify({ type: "subscribed", topic: message.topic }));
      }
    });
  }),
];

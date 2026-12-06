// A connect card saved before the instance served service marks as files
// (#3028) names its mark only by id (`icon`). Clients draw a mark from its
// files, so each read fills them in from the id, as a new card is written.

import { serviceIconUrls } from "@rome/api-types/service-icons";

/**
 * `messages` with every connect card that names a mark but no files given
 * the files' URLs. A message with no such card is handed back as it is.
 */
export function withConnectCardMarks<T extends { content: string }>(messages: T[]): T[] {
  return messages.map((message) => {
    if (!message.content.includes('"connect_card"')) return message;
    let parts: unknown;
    try {
      parts = JSON.parse(message.content);
    } catch {
      return message;
    }
    if (!Array.isArray(parts)) return message;
    let changed = false;
    const next = parts.map((part: unknown) => {
      const card = part as Record<string, unknown> | null;
      if (card?.type !== "connect_card" || "iconUrl" in card || typeof card.icon !== "string") {
        return part;
      }
      const urls = serviceIconUrls(card.icon);
      if (!urls.iconUrl) return part;
      changed = true;
      return { ...card, ...urls };
    });
    return changed ? { ...message, content: JSON.stringify(next) } : message;
  });
}

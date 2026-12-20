import { wellFormedParts } from "@rome/api-types/transcript-parts";
import type { ChatMessage, TranscriptPart } from "@/lib/chat-types";

// Parse a message's `content` JSON string into its part array. A non-array /
// non-JSON payload degrades to a single text block so callers never throw.
export function parseEntries(content: string): TranscriptPart[] {
  try {
    const parsed = JSON.parse(content);
    return Array.isArray(parsed) ? parsed.flatMap(wellFormedParts) : [{ type: "text", content }];
  } catch {
    return [{ type: "text", content }];
  }
}

/**
 * The parts of one message that are drawn. A provider failure card says why
 * the turn did not run and what to do, so it takes the place of the error
 * written beside it, which only older clients draw.
 */
export function withoutExplainedErrors<T extends { type: string }>(parts: T[]): T[] {
  return parts.some((part) => part.type === "provider_failure")
    ? parts.filter((part) => part.type !== "error")
    : parts;
}

// Per-message parse cache. The same message content gets parsed across several
// derivation passes and every render; this parses each (id, content) version
// exactly once. Keyed by message id, re-parsed only when its content changes.
const cache = new Map<string, { content: string; blocks: TranscriptPart[] }>();

export function parseMessageEntries(msg: Pick<ChatMessage, "id" | "content">): TranscriptPart[] {
  const hit = cache.get(msg.id);
  if (hit && hit.content === msg.content) return hit.blocks;
  const blocks = parseEntries(msg.content);
  cache.set(msg.id, { content: msg.content, blocks });
  return blocks;
}

// The line a stored comment reads as where only text is read: a chat's
// history and the recent messages a renewed session is handed.
// docs/domains/chats.md#comment

/**
 * `On "<quote>" and "<quote>": <note>` for a `comment` part, else undefined.
 * A comment with no note is its quotes alone.
 */
export function commentText(part: unknown): string | undefined {
  if (typeof part !== "object" || part === null) return undefined;
  const { type, quotes, note } = part as { type?: unknown; quotes?: unknown; note?: unknown };
  if (type !== "comment" || !Array.isArray(quotes)) return undefined;
  const quoted = quotes
    .map((quote) => (quote as { text?: unknown } | null)?.text)
    .filter((text): text is string => typeof text === "string" && text.trim() !== "")
    .map((text) => `"${text.replace(/\s+/g, " ").trim()}"`);
  if (quoted.length === 0) return undefined;
  const said = typeof note === "string" && note.trim() ? `: ${note.trim()}` : "";
  return `On ${quoted.join(" and ")}${said}`;
}

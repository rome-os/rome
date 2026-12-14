/**
 * A chat search result that matched a message opens its chat on that message.
 * The dialog puts the message in the history state of the navigation, and the
 * chat that opens reads it once its first page is drawn, then takes it out so
 * a reload or Back does not jump again.
 */
const JUMP_KEY = "searchJump";

interface SearchJump {
  sessionId: string;
  messageId: string;
}

/** The history state that opens chat `sessionId` on message `messageId`. */
export function searchJumpState(sessionId: string, messageId: string): Record<string, unknown> {
  return { [JUMP_KEY]: { sessionId, messageId } satisfies SearchJump };
}

/** The message `state` asks chat `sessionId` to open on, or null. */
export function searchJumpOf(state: unknown, sessionId: string | null): string | null {
  if (!sessionId || typeof state !== "object" || state === null) return null;
  const jump = (state as Record<string, unknown>)[JUMP_KEY] as Partial<SearchJump> | undefined;
  if (!jump || jump.sessionId !== sessionId || typeof jump.messageId !== "string") return null;
  return jump.messageId || null;
}

/** `state` without its jump, or null when nothing else is left. */
export function withoutSearchJump(state: unknown): Record<string, unknown> | null {
  if (typeof state !== "object" || state === null) return null;
  const { [JUMP_KEY]: _jump, ...rest } = state as Record<string, unknown>;
  return Object.keys(rest).length > 0 ? rest : null;
}

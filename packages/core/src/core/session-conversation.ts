import type { RomeSessionRef, RomeSessionType } from "@rome-os/app-runtime";
import type { WebChatRepository } from "../webchat/repository.js";
import { createLogger } from "../logger.js";
import { walkToRoot } from "../agent/index.js";
import { isConciergeAgent } from "../webchat/privacy.js";
import { parseSessionKey, webchatConversationOfKey } from "./agent-session-key.js";

const log = createLogger("session-conversation");

/** The chat that has a session, as the web chat side holds it. */
export interface SessionChat {
  id: string;
  name: string;
  type: RomeSessionType;
}

type ChatRow = { id: string; name: string; type: string } | null;

async function readChat(
  read: () => Promise<ChatRow>,
  context: Record<string, string>,
): Promise<SessionChat | undefined> {
  let chat: ChatRow;
  try {
    chat = await read();
  } catch (err) {
    // The lookup only refines where turns record, so it must not fail the turn.
    log.warn("failed to read the chat that has a session", {
      ...context,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
  if (!chat) return undefined;
  const { id, name, type } = chat;
  return { id, name, type: type as RomeSessionType };
}

/**
 * Which chat has this session, asked by the session's id. Participation owns
 * the question; the web chat side answers it until Participation has the
 * query. A failed read counts as no chat.
 */
export async function findSessionChat(
  webchatRepo: Pick<WebChatRepository, "chatOfSession"> | undefined,
  sessionId: string,
): Promise<SessionChat | undefined> {
  if (!webchatRepo) return undefined;
  return await readChat(() => webchatRepo.chatOfSession(sessionId), { sessionId });
}

/** The chat with this id, while it still exists. A failed read counts as no chat. */
export async function findChat(
  webchatRepo: Pick<WebChatRepository, "getSession"> | undefined,
  chatId: string,
): Promise<SessionChat | undefined> {
  if (!webchatRepo) return undefined;
  return await readChat(() => webchatRepo.getSession(chatId), { chatId });
}

/**
 * The chat whose own session this is, asked by the session's id, while that
 * chat still exists: a web chat's, decided from the key the web chat side
 * minted for it, or a chat on a connection's Concierge session, under that
 * chat's address (docs/domains/chats.md#chat-on-a-connection). A subagent's
 * or a fork's session under either is not the chat's own, nor is another
 * agent's session on a connection, which runs by its own settings.
 */
export async function findOwnWebChat(
  webchatRepo: Pick<
    WebChatRepository,
    "continuityKeyOfSession" | "getSession" | "agentOfSession" | "findChatIdByAddress"
  >,
  sessionId: string,
): Promise<Awaited<ReturnType<WebChatRepository["getSession"]>>> {
  const key = await webchatRepo.continuityKeyOfSession(sessionId);
  if (!key) return null;
  const chatId = webchatConversationOfKey(key);
  if (chatId) return await webchatRepo.getSession(chatId);
  const root = walkToRoot(key);
  const parsed = parseSessionKey(root);
  if (root.hasParent || parsed.kind !== "channel") return null;
  if (!isConciergeAgent(await webchatRepo.agentOfSession(sessionId))) return null;
  const found = await webchatRepo.findChatIdByAddress(parsed.channel, parsed.threadId);
  const chat = found ? await webchatRepo.getSession(found) : null;
  return chat?.type === "channel" ? chat : null;
}

/**
 * The event as a turn's recorder hands it on: a session's start names the
 * dashboard chat the turn records in. The session's own event names none,
 * since which chat a turn records in is the chat side's to say.
 */
export function withRomeSession<T extends { type: string }>(
  event: T,
  romeSession: RomeSessionRef,
): T {
  return event.type === "session_init" ? { ...event, romeSession } : event;
}

/** A session as its opener holds it. */
interface OpenedSession {
  sessionId: string;
  key: { agentName: string; channelThreadKey: string };
}

/**
 * Tell the chat side what an opener knows right after it acquires a session:
 * the chat it names has the session. Every caller that acquires a session
 * calls this, naming a chat or not. The link names the chat the last opener
 * named, and replacing another chat is logged, since one continuity key
 * belongs to one chat. An opener that is not trusted to move the link passes
 * `replace: false`, and only fills a link the row lacks.
 */
export async function openedInChat(
  webchatRepo: Pick<WebChatRepository, "recordSessionInChat"> | undefined,
  session: OpenedSession,
  chatId: string | undefined,
  options: { replace?: boolean } = {},
): Promise<void> {
  noteOpenerChat(session, chatId);
  if (!chatId || !webchatRepo) return;
  const replaced = await webchatRepo.recordSessionInChat(session.sessionId, chatId, {
    replace: options.replace ?? true,
  });
  if (replaced) {
    log.warn("agent session serves a different conversation than requested", {
      sessionId: session.sessionId,
      agentName: session.key.agentName,
      channelThreadKey: session.key.channelThreadKey,
      storedChatId: replaced,
      requestedChatId: chatId,
    });
  }
}

// Temporary, until ZHA-157 decides where a turn records when its caller names
// no chat. An open session's later turns that name no chat record into the
// chat its opener named, as they did when the session held that chat itself.
// Kept per open session in this process, so a reopened session forgets it.
// The first caller to acquire an open session is the one that opened it.
const openerChats = new WeakMap<object, string | undefined>();

/** Note the chat the caller that opened `session` named, before anything is recorded. */
export function noteOpenerChat(session: object, chatId: string | undefined): void {
  if (!openerChats.has(session)) openerChats.set(session, chatId);
}

/** The chat the caller that opened `session` named, while it stays open. */
export function openerChat(session: object): string | undefined {
  return openerChats.get(session);
}

import { randomUUID } from "crypto";

/** A Concierge chat as the box lists it. */
export interface QuickChat {
  id: string;
  name: string;
  main: boolean;
}

/** A fetch that carries the open Rome's session, as the main window's requests do. */
export type RomeFetch = (url: string, init?: RequestInit) => Promise<Response>;

/** A Rome answer that was not a success, with its status. */
export class RomeRequestError extends Error {
  constructor(readonly status: number) {
    super(`Rome answered ${status}`);
  }

  /** Signed out, or the session no longer reaches this Rome. */
  get signedOut(): boolean {
    return this.status === 401 || this.status === 403;
  }
}

async function json<T>(fetch: RomeFetch, url: string): Promise<T> {
  const res = await fetch(url, { credentials: "include" });
  if (!res.ok) throw new RomeRequestError(res.status);
  return (await res.json()) as T;
}

interface SessionRow {
  id: string;
  pinnedAt?: string | null;
  activityAt?: string | null;
}

const time = (value: string | null | undefined, missing: number): number => {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(parsed) ? missing : parsed;
};

/**
 * The person's Concierge chats: the main chat, then the topic chats as the
 * dashboard's chat list orders them, pinned first, the latest pinned on top,
 * then the latest active. A topic chat the chat list has not caught up with
 * yet counts as the newest.
 */
export async function loadChats(fetch: RomeFetch, origin: string): Promise<QuickChat[]> {
  const [concierge, sessions] = await Promise.all([
    json<{ chats: QuickChat[] }>(fetch, `${origin}/api/concierge/chats`),
    json<SessionRow[]>(fetch, `${origin}/api/chat/sessions?scope=mine`),
  ]);
  const listed = new Map(sessions.map((row) => [row.id, row]));
  const main = concierge.chats.filter((chat) => chat.main);
  const topics = concierge.chats
    .filter((chat) => !chat.main)
    .map((chat) => {
      const row = listed.get(chat.id);
      return {
        chat,
        pin: time(row?.pinnedAt, Number.NEGATIVE_INFINITY),
        activity: row ? time(row.activityAt, 0) : Number.POSITIVE_INFINITY,
      };
    })
    .sort((a, b) => (a.pin !== b.pin ? b.pin - a.pin : b.activity - a.activity))
    .map(({ chat }) => chat);
  return [...main, ...topics].map(({ id, name, main: isMain }) => ({ id, name, main: isMain }));
}

/**
 * Sends one message to a chat, as the chat's own message box sends text and
 * files. A message sent again after a failure keeps its first `inputId`, so a
 * message the Rome took before the answer was lost is not posted twice.
 */
export function createSender(fetch: RomeFetch) {
  let failed: { chatId: string; text: string; inputId: string } | null = null;
  return async (
    origin: string,
    chatId: string,
    text: string,
    files: readonly File[] = [],
  ): Promise<void> => {
    const inputId =
      failed && failed.chatId === chatId && failed.text === text ? failed.inputId : randomUUID();
    const body = new FormData();
    body.set("text", text);
    body.set("priority", "now");
    body.set("inputId", inputId);
    for (const file of files) body.append("files", file, file.name);
    try {
      const res = await fetch(`${origin}/api/chat/sessions/${encodeURIComponent(chatId)}/turns`, {
        method: "POST",
        body,
        credentials: "include",
      });
      if (!res.ok) throw new RomeRequestError(res.status);
      failed = null;
    } catch (err) {
      failed = { chatId, text, inputId };
      throw err;
    }
  };
}

// A Concierge chat's memory: one Markdown file under the memory folder's
// `chats/`, for what holds only in that chat, such as how its work should go
// and what the team lets it decide. Agents write it as they write the rest of
// memory. Rome reads it into the messages of the chat and of its tasks, since
// a resumed thread never reads its system prompt again.
// docs/domains/chats.md#chat-memory

import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { getProfileMemoryDir } from "../paths.js";

/** The folder of the chats' files, inside the memory folder. */
export const CHAT_MEMORY_DIR = "chats";

/** The most of a chat's memory its header carries, in characters. */
export const CHAT_MEMORY_MAX_CHARS = 16_000;

const hashOf = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12);

/** Where a chat's memory lives, from the memory folder's root, as the Memory page names it. */
export function chatMemoryPath(chatId: string): string {
  const plain = chatId.replace(/[^A-Za-z0-9._-]/g, "_");
  // A chat on a connection has colons in its id, which not every file system
  // takes, and an id of any length: a hash tells apart two that read the same.
  const name =
    plain === chatId && plain.length <= 100 ? plain : `${plain.slice(0, 100)}-${hashOf(chatId)}`;
  return `memory/${CHAT_MEMORY_DIR}/${name}.md`;
}

export interface ChatMemory {
  /** What the chat's memory holds, trimmed, or empty for none. Throws when it cannot be read. */
  read(chatId: string): Promise<string>;
  /** Removes the memory of a chat that was deleted. */
  remove(chatId: string): Promise<void>;
}

export function createChatMemory(memoryDir = getProfileMemoryDir()): ChatMemory {
  const fileOf = (chatId: string) =>
    join(memoryDir, CHAT_MEMORY_DIR, basename(chatMemoryPath(chatId)));
  return {
    async read(chatId) {
      try {
        return (await readFile(fileOf(chatId), "utf8")).trim();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
        throw error;
      }
    },
    async remove(chatId) {
      await rm(fileOf(chatId), { force: true });
    },
  };
}

const attr = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/**
 * The header a turn in Concierge chat `chatId`, or in a task started from it,
 * reads the chat's memory in. It is sticky (core/sticky-headers.ts): the
 * session leaves it out while it is unchanged, so a chat with none says so
 * with an empty block once. A file too long to show whole carries a hash of
 * all of it, so a change past the cut sends the header again.
 */
export function chatMemoryBlock(chatId: string, text: string): string {
  const open = `<chat_memory chat="${attr(chatId)}" path="${chatMemoryPath(chatId)}"`;
  if (!text) return `${open}/>`;
  const chars = Array.from(text);
  const cut = chars.length > CHAT_MEMORY_MAX_CHARS;
  const shown = cut
    ? `${chars.slice(0, CHAT_MEMORY_MAX_CHARS).join("")}\n(Cut here: the file goes on. Read the rest there.)`
    : text;
  const revision = cut ? ` revision="${hashOf(text)}"` : "";
  // A tag in the file can neither end the header early nor pass for the turn's own message.
  const sealed = shown.replace(/<(?=\/?\s*(?:chat_memory|current_message)\b)/gi, "&lt;");
  return `${open}${revision}>\n${sealed}\n</chat_memory>`;
}

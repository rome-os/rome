// A Concierge chat's memory: one Markdown file under the memory folder's
// `chats/`, for what holds only in that chat, such as how its work should go
// and what the team lets it decide. Agents write it as they write the rest of
// memory. Rome reads it into the messages of the chat and of its tasks, since
// a resumed thread never reads its system prompt again.
// docs/domains/chats.md#chat-memory

import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { createLogger } from "../logger.js";
import { getProfileMemoryDir } from "../paths.js";

const log = createLogger("chat-memory");

/** The folder of the chats' files, inside the memory folder. */
export const CHAT_MEMORY_DIR = "chats";

/** The most of a chat's memory its header carries, in characters. */
export const CHAT_MEMORY_MAX_CHARS = 16_000;

/** Where a chat's memory lives, from the memory folder's root, as the Memory page names it. */
export function chatMemoryPath(chatId: string): string {
  // A chat on a connection has colons in its id, which not every file system takes.
  return `memory/${CHAT_MEMORY_DIR}/${chatId.replace(/[^A-Za-z0-9._-]/g, "_")}.md`;
}

export interface ChatMemory {
  /** What the chat's memory holds, trimmed, or empty for none. */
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
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          log.warn("failed to read a chat's memory", {
            chatId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return "";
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
  const revision = cut
    ? ` revision="${createHash("sha256").update(text).digest("hex").slice(0, 12)}"`
    : "";
  // A closing tag in the file would end the header early.
  return `${open}${revision}>\n${shown.replaceAll("</chat_memory", "&lt;/chat_memory")}\n</chat_memory>`;
}

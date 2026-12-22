// Chats kept their instructions on their row, as notes and decisions, before
// they moved to a memory file (docs/domains/chats.md#chat-memory). This moves
// each chat's, as they are, into its file. It runs once, at startup: a
// `settings` key records the run. The column stays for one more release, so
// an instance that goes back to the build before this one still has them.

import { randomUUID } from "node:crypto";
import { access, mkdir, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { isNotNull } from "drizzle-orm";
import type { DrizzleDb } from "../db/index.js";
import type { SettingsRepository } from "../db/repositories/settings.js";
import { romeSessions, type StoredChatInstructions } from "../db/schema/system.js";
import { createLogger } from "../logger.js";
import { getProfileMemoryDir } from "../paths.js";
import { CHAT_MEMORY_DIR, chatMemoryPath } from "./chat-memory.js";
import { isMainConciergeChat, MAIN_CHAT_NAME } from "./main-chat.js";
import { connectionChatName } from "./service.js";

const log = createLogger("chat-memory-backfill");

/** Set in `settings` once every chat's instructions are in its file. */
const DONE_KEY = "backfill.chatMemoryFiles";

/** A chat's instructions as its memory file, headed by the chat's name. */
export function memoryOfInstructions(name: string, stored: StoredChatInstructions): string {
  const decisions = (stored.decisions ?? []).map((decision) => {
    const from = [
      `from: "${decision.source}"`,
      ...(decision.taskId ? [`task ${decision.taskId}`] : []),
      decision.at.slice(0, 10),
    ].join("; ");
    return `- ${decision.scope ? `${decision.scope}: ` : ""}${decision.text} (${from})`;
  });
  return `${[`# ${name}`, stored.notes, decisions.join("\n")].filter(Boolean).join("\n\n")}\n`;
}

/** Answers how many files it wrote. Throws on a failure, and the next run goes on from there. */
export async function backfillChatMemory(
  db: DrizzleDb,
  settings: Pick<SettingsRepository, "get" | "set">,
  memoryDir = getProfileMemoryDir(),
): Promise<number> {
  if (await settings.get(DONE_KEY)) return 0;
  const rows = db
    .select({
      id: romeSessions.id,
      agentName: romeSessions.agentName,
      name: romeSessions.name,
      channel: romeSessions.sourceChannel,
      threadId: romeSessions.sourceThreadId,
      threadName: romeSessions.sourceThreadName,
      threadType: romeSessions.sourceThreadType,
      stored: romeSessions.chatInstructions,
    })
    .from(romeSessions)
    .where(isNotNull(romeSessions.chatInstructions))
    .all();
  let written = 0;
  for (const row of rows) {
    if (!row.stored || (!row.stored.notes && !row.stored.decisions?.length)) continue;
    const file = join(memoryDir, CHAT_MEMORY_DIR, basename(chatMemoryPath(row.id)));
    // Moved by an earlier run that did not finish.
    if (
      await access(file).then(
        () => true,
        () => false,
      )
    )
      continue;
    const name =
      row.channel && row.channel !== "webchat" && row.threadId
        ? connectionChatName(row.name, {
            channel: row.channel,
            threadId: row.threadId,
            place: row.threadName?.trim() || null,
            direct: row.threadType === "private",
          })
        : isMainConciergeChat(row)
          ? MAIN_CHAT_NAME
          : row.name;
    await mkdir(join(memoryDir, CHAT_MEMORY_DIR), { recursive: true });
    // Whole or not at all, so a crash leaves no half a file that a later run takes as moved.
    const temp = `${file}.${randomUUID()}.tmp`;
    await writeFile(temp, memoryOfInstructions(name, row.stored));
    await rename(temp, file);
    written += 1;
  }
  await settings.set(DONE_KEY, true);
  if (written > 0) log.info("moved chat instructions to memory files", { written });
  return written;
}

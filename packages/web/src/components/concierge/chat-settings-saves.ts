/** What one save of a chat's settings stores. */
export type SaveOf = "name" | "folders";

/**
 * Each chat's saves still running, also after the layer or the chat was left.
 * A folder edit waits for the one before it, whose list it builds on. A name
 * waits only for another name, so no rename is held back until after one made
 * somewhere else.
 */
const running = new Map<string, Promise<boolean>>();

/** Runs `save` in its turn. It never rejects, and answers whether it stored. */
export function queueSave(chatId: string, of: SaveOf, save: () => Promise<boolean>) {
  const key = `${of}:${chatId}`;
  const before = running.get(key) ?? Promise.resolve(true);
  const queued = before
    .then(async (stored) => (await save()) && stored)
    .finally(() => {
      if (running.get(key) === queued) running.delete(key);
    });
  running.set(key, queued);
}

/** Once no save of the chat is left running, so its settings read as they will stay. */
export const savesDone = (chatId: string) =>
  Promise.all([running.get(`name:${chatId}`), running.get(`folders:${chatId}`)]);

/** Once no folder edit of the chat is left running: whether they were all stored. */
export const foldersStored = (chatId: string) =>
  running.get(`folders:${chatId}`) ?? Promise.resolve(true);

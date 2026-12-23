/** What one save of a chat's settings stores. */
export type SaveOf = "name" | "folders";

/**
 * Each chat's saves still running, also after the layer or the chat was left.
 * A folder edit waits for the one before it, whose list it builds on. A name
 * waits only for another name, so no rename is held back until after one made
 * somewhere else.
 */
const running = new Map<string, Promise<void>>();

export function queueSave(chatId: string, of: SaveOf, save: () => Promise<void>) {
  const key = `${of}:${chatId}`;
  const queued = (running.get(key) ?? Promise.resolve()).then(save).finally(() => {
    if (running.get(key) === queued) running.delete(key);
  });
  running.set(key, queued);
}

/** Once no save of the chat is left running, so its settings read as they will stay. */
export const savesDone = (chatId: string) =>
  Promise.all([running.get(`name:${chatId}`), running.get(`folders:${chatId}`)]);

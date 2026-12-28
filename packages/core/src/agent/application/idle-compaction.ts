// When an idle chat's thread is compacted: before its provider drops the
// prompt cache. docs/concepts/sessions.md#idle-compaction

/** Below this context, writing the thread back to the cache costs too little to give up detail for. */
export const IDLE_COMPACTION_TOKENS = 200_000;

/** The first compaction starts this long before the cache goes, so others that wait for it still make it. */
const LEAD_MS = 6 * 60_000;
/** Closer than this to the end, the compaction would likely read an uncached thread. */
const LAST_START_MS = 60_000;

/** Past this a compaction is stuck, and is stopped. */
export const IDLE_COMPACTION_TIMEOUT_MS = 5 * 60_000;

/** How a closed session left its thread. */
export interface IdleThread {
  /** Unset when the provider did not say. */
  contextTokens: number | undefined;
  /** Unset when the cache goes too soon to act on. */
  promptCacheMinutes: number | undefined;
  /** When its last turn ended, in epoch ms. */
  lastTurnAt: number;
}

/** When a compaction of the thread may start, in epoch ms, or null when it is not worth one. */
export function idleCompactionWindow(thread: IdleThread): { from: number; until: number } | null {
  if (thread.contextTokens === undefined || thread.contextTokens < IDLE_COMPACTION_TOKENS) {
    return null;
  }
  if (thread.promptCacheMinutes === undefined) return null;
  const cacheEnds = thread.lastTurnAt + thread.promptCacheMinutes * 60_000;
  return { from: cacheEnds - LEAD_MS, until: cacheEnds - LAST_START_MS };
}

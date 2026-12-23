// The mailboxes the Concierge can follow, read and kept for a short while. New mail is
// announced whether or not anyone follows it (new-mail.ts).

import { createLogger } from "../logger.js";

const log = createLogger("watch-sources");

/** Sources change with connections, so their list is reused for at most this long. */
const SOURCES_TTL_MS = 30_000;

/** What following and event waits ask of a mailbox. */
export interface MailSource {
  kind: "google" | "microsoft";
  label: string;
  /** What its new mail is published on. */
  topic: string;
  status(): Promise<MailStatus>;
  /** Checks whether its new mail is subscribed to, or subscribes to it. */
  ensure(dryRun: boolean): Promise<MailAnswer>;
}

/** Whether the mailbox can be followed now, and whose it is. */
export type MailStatus =
  | { status: "ready"; account: string }
  | { status: "not_connected" | "no_relay" | "error"; reason: string };

export type MailAnswer = { ok: true; subscription: string } | { ok: false; error: string };

/** A mailbox that can be followed, as last read. */
export interface WatchSource extends Pick<MailSource, "label" | "ensure"> {
  /** What a follow names it by: its connection's kind. */
  source: string;
  status: "ready" | "not_connected" | "no_relay" | "error";
  /** Why it is not ready. */
  statusReason?: string;
  /** The connected address, once it is ready. */
  account?: string;
}

async function sourceOf({
  kind,
  label,
  status,
  ensure,
}: Omit<MailSource, "topic">): Promise<WatchSource> {
  const now = await status();
  return {
    source: kind,
    label,
    ensure,
    status: now.status,
    ...(now.status === "ready" ? { account: now.account } : { statusReason: now.reason }),
  };
}

export type WatchSources = ReturnType<typeof createWatchSources>;

export function createWatchSources(mailboxes: readonly Omit<MailSource, "topic">[]) {
  const listeners: ((before: WatchSource[] | null, after: WatchSource[]) => void)[] = [];
  let last: { at: number; sources: WatchSource[] } | null = null;
  /** Every mailbox. A read is reused for a short while unless `fresh`. */
  const read = async (fresh = false): Promise<WatchSource[]> => {
    if (!fresh && last && Date.now() - last.at < SOURCES_TTL_MS) return last.sources;
    const sources = await Promise.all(mailboxes.map(sourceOf));
    const before = last?.sources ?? null;
    last = { at: Date.now(), sources };
    for (const listener of listeners) listener(before, sources);
    return sources;
  };
  let refreshing: Promise<unknown> | null = null;
  return {
    /** Each mailbox's name as people read it, by its source, connected or not. */
    labels: new Map<string, string>(mailboxes.map(({ kind, label }) => [kind, label])),
    read,
    /** The last read, or null before the first ends. */
    last: () => last?.sources ?? null,
    /** Reads the mailboxes again in the background when their read is stale, one read at a time. */
    refreshIfStale() {
      if (refreshing || (last && Date.now() - last.at < SOURCES_TTL_MS)) return;
      refreshing = read(true)
        .catch((error: unknown) => log.warn("mailboxes not read", { error: String(error) }))
        .finally(() => {
          refreshing = null;
        });
    },
    onRead(listener: (before: WatchSource[] | null, after: WatchSource[]) => void) {
      listeners.push(listener);
    },
  };
}

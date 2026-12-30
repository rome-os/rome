// The mailboxes the Concierge can follow, read and kept for a short while.

import { createLogger } from "../logger.js";

const log = createLogger("watch-sources");

/** Sources change with connections, so their list is reused for at most this long. */
const SOURCES_TTL_MS = 30_000;

/** What following asks of a mailbox. */
export interface MailSource {
  kind: "google" | "microsoft";
  label: string;
  /** Absent while the service has no mailbox connected. */
  connectionId?: string;
  /** Its address as far as Rome knows it without asking, also while it cannot be read. */
  address?: string;
  status(): Promise<MailStatus>;
  /** Has its service send its new mail, for a follow that is about to be stored. */
  listen(): Promise<MailAnswer>;
}

/** Whether the mailbox can be followed now, and whose it is. */
export type MailStatus =
  | { status: "ready"; account: string }
  | { status: "not_connected" | "no_relay" | "error"; reason: string };

/** `release` ends what `listen` began, once the follow is stored or given up. While someone
 *  follows the mailbox, the service goes on sending. */
export type MailAnswer = { ok: true; release(): Promise<void> } | { ok: false; error: string };

/** A mailbox that can be followed, as last read. */
export interface WatchSource
  extends Pick<MailSource, "label" | "connectionId" | "address" | "listen"> {
  /** Its connection's kind. With its address, what a follow names it by. */
  source: string;
  status: "ready" | "not_connected" | "no_relay" | "error";
  /** Why it is not ready. */
  statusReason?: string;
  /** The connected address, once it is ready. */
  account?: string;
}

async function sourceOf(mailbox: MailSource): Promise<WatchSource> {
  const { kind, label, connectionId, listen } = mailbox;
  const now = await mailbox.status();
  const address = now.status === "ready" ? now.account : mailbox.address;
  return {
    source: kind,
    label,
    ...(connectionId ? { connectionId } : {}),
    ...(address ? { address } : {}),
    listen,
    status: now.status,
    ...(now.status === "ready" ? { account: now.account } : { statusReason: now.reason }),
  };
}

export type WatchSources = ReturnType<typeof createWatchSources>;

/** `mailboxes` answers those there are now, and at least one for each service. */
export function createWatchSources(mailboxes: () => readonly MailSource[]) {
  const listeners: ((before: WatchSource[] | null, after: WatchSource[]) => void)[] = [];
  let last: { at: number; turn: number; sources: WatchSource[] } | null = null;
  let turns = 0;
  /** Every mailbox. A read is reused for a short while unless `fresh`. */
  const read = async (fresh = false): Promise<WatchSource[]> => {
    if (!fresh && last && Date.now() - last.at < SOURCES_TTL_MS) return last.sources;
    const turn = ++turns;
    const sources = await Promise.all(mailboxes().map(sourceOf));
    // One that began later knows the mailboxes better.
    if (last && last.turn > turn) return last.sources;
    const before = last?.sources ?? null;
    last = { at: Date.now(), turn, sources };
    for (const listener of listeners) listener(before, sources);
    return sources;
  };
  let refreshing: Promise<unknown> | null = null;
  return {
    /** Each service's name as people read it, by its source, connected or not. */
    labels: new Map<string, string>(mailboxes().map(({ kind, label }) => [kind, label])),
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

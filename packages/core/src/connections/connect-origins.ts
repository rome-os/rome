// Where connecting a kind started: who pressed Connect, and in which chat,
// kept from the start until its account connects, so what Rome posts once it
// is connected goes to that person, in that chat. Kept in memory, as setups
// are: a restart in between posts to the guardian's main chat.

/** Who started connecting a kind, and from which chat. */
export interface ConnectOrigin {
  /** The person who pressed Connect, as an owner key; null when not known. */
  owner: string | null;
  /** The chat Connect was pressed in, when it was pressed in one. */
  chatId?: string;
}

/**
 * How long a start waits for its account. Kept by kind, the latest start
 * winning: two people connecting one kind within this window is the case it
 * gets wrong, so it is kept short.
 */
const ORIGIN_TTL_MS = 10 * 60_000;

export class ConnectOrigins {
  readonly #byKind = new Map<string, ConnectOrigin & { at: number }>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** A connect of `kind` started; the latest start of a kind wins. */
  remember(kind: string, origin: ConnectOrigin): void {
    this.#byKind.set(kind, { ...origin, at: this.#now() });
  }

  /** Where the connect of `kind` that just finished started, once; null when unknown. */
  take(kind: string): ConnectOrigin | null {
    const origin = this.#byKind.get(kind);
    this.#byKind.delete(kind);
    if (!origin || this.#now() - origin.at > ORIGIN_TTL_MS) return null;
    return { owner: origin.owner, ...(origin.chatId ? { chatId: origin.chatId } : {}) };
  }
}

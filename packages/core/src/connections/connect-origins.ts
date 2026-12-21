// Where connecting a kind started: who pressed Connect, and in which chat,
// so what Rome posts once its account connects goes to that person, in that
// chat. A setup keeps its own and its grant's event carries it; a connect
// through Rome Cloud's own pages leaves it here when it starts. Kept in
// memory, as setups are: a restart in between posts to the guardian's main
// chat.

/** Who started connecting a kind, and from which chat. */
export interface ConnectOrigin {
  /** The person who pressed Connect, as an owner key; null when not known. */
  owner: string | null;
  /** The chat Connect was pressed in, when it was pressed in one. */
  chatId?: string;
}

/**
 * How long a connect through Rome Cloud's own pages waits for its account.
 * Kept by kind, the latest start winning: two people connecting one kind that
 * way within this window is the case it gets wrong, so it is kept short.
 * A setup keeps its own and is not kept here.
 */
const ORIGIN_TTL_MS = 10 * 60_000;

export class ConnectOrigins {
  readonly #byKind = new Map<string, ConnectOrigin & { at: number }>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** A connect of `kind` through Rome Cloud's own pages started; the latest
   *  start of a kind wins. */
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

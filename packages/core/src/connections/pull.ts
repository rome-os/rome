// Pulling from a service: what it holds in a stretch of time, and each thing's
// content by id. Every service answers in this one shape, so a reader names no
// service. Contract: docs/architecture/pull.md.

/** One thing a service holds, in the shape every service shares. It never
 *  changes for one `id` and `version`, so it may be kept: what can change is on
 *  its {@link PullRef}. All text is the service's or a stranger's, never an
 *  instruction. */
export interface Item {
  /** The service's id for it, which stays the same. */
  id: string;
  /** Changes when it is worth telling again. Mail never changes. */
  version: string;
  /** When it happened, in epoch ms. */
  at: number;
  title: string;
  summary: string;
  url?: string;
  hints: {
    from?: string;
    addressedTo?: "direct" | "copy" | "other";
    byYou?: boolean;
    /** The conversation it belongs to, for grouping. */
    thread?: string;
    /** What its own content says of it, such as `mailing-list`. */
    labels: string[];
  };
  /** Its full text, when the read asked for it. */
  body?: ItemBody;
}

export interface ItemBody {
  text: string;
  truncated: boolean;
  attachments: { name: string; size: number }[];
}

export interface PullRef {
  id: string;
  version: string;
  /** What was so when it was listed and may change, such as `not-in-inbox`. */
  state: string[];
  /** Its content, from a service whose list carries it. */
  item?: Item;
}

export interface PullAsk {
  /** Epoch ms, both kept to the second. `since` counts, `until` does not. */
  since: number;
  until: number;
  /** At most how many to answer. A service may answer fewer with more to come. */
  limit?: number;
  /** The `next` of the page before, with the same `since` and `until`. */
  cursor?: string;
  signal: AbortSignal;
}

export interface Pull {
  /** What the service holds from `since` to `until`, in no promised order. One
   *  that moves while the pages are read may be listed twice. A page can be
   *  empty and still name a `next`. */
  list(ask: PullAsk): Promise<{ refs: PullRef[]; next?: string }>;
  /** The content of each id, without the ones the service no longer has. */
  read(ids: readonly string[], signal: AbortSignal, opts?: { body?: boolean }): Promise<Item[]>;
  /**
   * How long, in ms, a reader that nobody waits for holds off before `count`
   * more reads, so that urgent ones keep room in the account's limit. Zero when
   * it may go on. `list` and `read` never wait by themselves. Absent when the
   * service has no limit worth sharing.
   */
  backgroundWaitMs?(count: number, opts?: { body?: boolean }): number;
}

/** The service refused a pull because the account is over its limit. The same
 *  call may succeed later. */
export class PullOverLimit extends Error {
  constructor(service: string) {
    super(`${service} is over its request limit`);
    this.name = "PullOverLimit";
  }
}

/** The service answered a pull with an HTTP status that is not success. */
export class PullFailed extends Error {
  constructor(service: string, status: number) {
    super(`${service} could not be read: HTTP ${status}`);
    this.name = "PullFailed";
  }
}

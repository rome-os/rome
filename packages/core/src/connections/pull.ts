// Pulling from a service: what it holds in a stretch of time or by a search, and
// each thing's content by id. Every service answers in this one shape, so a reader names no
// service. Contract: docs/architecture/pull.md.

import type { Effect } from "effect";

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
  /** What was so when it was listed or read and may change, such as `not-in-inbox` or `sent`. */
  state: string[];
  /** Its content, from a service whose list carries it. A search always has it. */
  item?: Item;
}

/** One thing read by its id. Only its `item` may be kept. */
export type PullRead = PullRef & { item: Item };

/** A stretch of time in epoch ms, kept to the second. `since` counts, `until` does not. */
export interface PullWindow {
  since: number;
  until: number;
}

/** What to look for with the service's own search. Everything given must match. */
export interface PullSearch extends Partial<PullWindow> {
  /** Words anywhere in it, in any order. A phrase in double quotes stays one. */
  words?: string;
  /** Who it is from, by name or address. */
  from?: string;
  /** One conversation, as `hints.thread` names it. Goes without `words` and `from`. */
  thread?: string;
}

export type PullerAsk = {
  /** At most how many to answer. A service may answer fewer with more to come. */
  limit?: number;
  /** The `next` of the page before, with everything else the same. */
  cursor?: string;
} & ((PullWindow & { find?: undefined }) | { find: PullSearch });

export type PullAsk = PullerAsk & { signal: AbortSignal };

export interface PullPage {
  refs: PullRef[];
  next?: string;
  /** The service stopped at its own maximum, so older matches may be missing. */
  cutOff?: boolean;
}

export interface Pull {
  /** The account's address, lower-cased, as the service's announcements name it. A
   *  grant may name another one for the same account. */
  address(signal: AbortSignal): Promise<string>;
  /** What came in from `since` to `until`, in no promised order, or what `find`
   *  matches, newest first and with what the person sent. One that moves while
   *  the pages are read may be listed twice. A page can be empty and still name
   *  a `next`. */
  list(ask: PullAsk): Promise<PullPage>;
  /** Each id with its content and its state now, without the ones the service no longer has. */
  read(ids: readonly string[], signal: AbortSignal, opts?: { body?: boolean }): Promise<PullRead[]>;
  /**
   * How long, in ms, a reader that nobody waits for holds off before `count`
   * more reads, so that urgent ones keep room in the account's limit. Zero when
   * it may go on. `list` and `read` never wait by themselves. Absent when the
   * service has no limit worth sharing.
   */
  backgroundWaitMs?(count: number, opts?: { body?: boolean }): number;
}

/** A {@link Pull} as a kind builds it. An interrupt ends the request. */
export interface Puller extends Pick<Pull, "backgroundWaitMs"> {
  address(): Effect.Effect<string, Error>;
  list(ask: PullerAsk): Effect.Effect<PullPage, Error>;
  read(ids: readonly string[], opts?: { body?: boolean }): Effect.Effect<PullRead[], Error>;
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

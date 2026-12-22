// Reading the guardian's mail live, through core's pull actions. Core says how
// long to leave the mailbox to new mail; the waiting happens here. Contract:
// docs/architecture/pull.md.

import { setTimeout as delay } from "node:timers/promises";
import { createAppLogger, type RomeAppContext } from "@rome-os/app-runtime";
import type { MailReadsRepository } from "../db/repositories/mail-reads.js";

const log = createAppLogger("dream");

const HOUR_MS = 3_600_000;
/** How far back a dream goes for mail that earlier dreams could not read. */
export const MAX_MAIL_DAYS = 14;
/** The most ids one `core:pull_read` takes. */
const BATCH = 50;
/** The waits between calls that read nothing. Then the mailbox counts as unreadable.
 *  Longer than core asks for: new mail may take the room that a short wait frees. */
const WAITS_MS = [15_000, 30_000, 60_000, 120_000, 240_000];
/** Errors that another try cannot change. A refusal for the limit is no error here. */
const LASTING = /^not_working:|HTTP 4(?!08)\d\d$/;

export interface Mailbox {
  connectionId: string;
  kind: string;
  label: string;
  account?: string;
  working: boolean;
}

export interface MailItem {
  id: string;
  at: number;
  title: string;
  summary: string;
  url?: string;
  hints: {
    from?: string;
    addressedTo?: string;
    byYou?: boolean;
    thread?: string;
    labels: string[];
  };
  body?: { text: string; truncated: boolean; attachments: { name: string; size: number }[] };
}

export interface MailRef {
  id: string;
  state: string[];
  item?: MailItem;
}

interface Refusable {
  overLimit?: true;
}
interface ListAnswer extends Refusable {
  refs: MailRef[];
  next?: string;
}
interface ReadAnswer extends Refusable {
  items: MailItem[];
  left: string[];
  waitMs?: number;
}

export class MailPull {
  constructor(
    private readonly appContext: Pick<RomeAppContext, "runAction">,
    private readonly sleep: (ms: number) => Promise<unknown> = delay,
  ) {}

  /** Core knows these without asking a service, so an error is not tried again. */
  async mailboxes(): Promise<Mailbox[]> {
    const result = await this.appContext.runAction("core:pull_sources", {});
    if (result.status !== "ok")
      throw new Error(result.status === "error" ? result.error : "The mailboxes are not known.");
    return (result.data as { sources: Mailbox[] }).sources;
  }

  list(
    { connectionId }: Pick<Mailbox, "connectionId">,
    window: { since: number; until: number },
    page: { limit: number; cursor?: string },
  ): Promise<ListAnswer> {
    return this.call<ListAnswer>(
      "core:pull_list",
      {
        connectionId,
        since: new Date(window.since).toISOString(),
        until: new Date(window.until).toISOString(),
        ...page,
      },
      ({ overLimit }) => overLimit === true,
    );
  }

  /** The mail of each id, without the ones the mailbox no longer has. Holds off
   *  whenever new mail needs the mailbox's limit, so a long list takes minutes. */
  async read({ connectionId }: Pick<Mailbox, "connectionId">, ids: string[]): Promise<MailItem[]> {
    const items: MailItem[] = [];
    let left = ids;
    while (left.length > 0) {
      const batch = left.slice(0, BATCH);
      const answer = await this.call<ReadAnswer>(
        "core:pull_read",
        { connectionId, ids: batch },
        (data) => data.left.length === batch.length,
      );
      items.push(...answer.items);
      left = [...answer.left, ...left.slice(BATCH)];
      const wait = answer.waitMs ?? (answer.overLimit ? WAITS_MS[0] : undefined);
      if (wait) await this.sleep(wait);
    }
    return items;
  }

  /** Calls again after an error or when nothing was read, waiting longer each
   *  time. Throws what the last one said, at once when it will not change. */
  private async call<T>(
    name: string,
    args: Record<string, unknown>,
    nothing: (data: T) => boolean = () => false,
  ): Promise<T> {
    for (let tries = 0; ; tries++) {
      const result = await this.appContext.runAction(name, args);
      if (result.status === "ok" && !nothing(result.data as T)) return result.data as T;
      const error =
        result.status === "error" ? result.error : "The mailbox is at its request limit.";
      const wait = WAITS_MS[tries];
      if (wait === undefined || LASTING.test(error)) throw new Error(error);
      await this.sleep(wait);
    }
  }
}

/** Names a mailbox across a disconnect, which gives its connection a new id. */
export const mailboxKey = ({ kind, account, connectionId }: Mailbox) =>
  `${kind}:${account ?? connectionId}`;

/** Where a dream starts reading a mailbox: its window, or earlier when the
 *  dreams before it did not learn from all mail until then. */
export function readFrom(
  reads: Pick<MailReadsRepository, "resumeFrom">,
  mailbox: Mailbox,
  windowHours: number,
  until: number,
): number {
  const resume = reads.resumeFrom(mailboxKey(mailbox))?.getTime() ?? until;
  return Math.max(
    until - Math.max(MAX_MAIL_DAYS * 24, windowHours) * HOUR_MS,
    Math.min(until - windowHours * HOUR_MS, resume),
  );
}

/** Records where a run starts in each mailbox, so that a later dream can start
 *  there too when this one is skipped, or fails before it learned from the mail. */
export async function beginMail(
  mail: MailPull,
  reads: MailReadsRepository,
  runId: string,
  windowHours: number,
): Promise<void> {
  const now = Date.now();
  for (const mailbox of await mail.mailboxes())
    reads.began(runId, mailboxKey(mailbox), new Date(readFrom(reads, mailbox, windowHours, now)));
}

/** Whether any mailbox that can be read holds mail a dream would read now. */
export async function mailWaits(
  mail: MailPull,
  reads: Pick<MailReadsRepository, "resumeFrom">,
  windowHours: number,
  now = Date.now(),
): Promise<boolean> {
  for (const mailbox of (await mail.mailboxes()).filter(({ working }) => working)) {
    const window = { since: readFrom(reads, mailbox, windowHours, now), until: now };
    try {
      let cursor: string | undefined;
      do {
        // Outlook drops sent and deleted mail from a page after fetching it, so
        // a page of one could take a request for each of those.
        const page = await mail.list(mailbox, window, { limit: 100, cursor });
        if (page.refs.length > 0) return true;
        cursor = page.next;
      } while (cursor);
    } catch (error) {
      log.warn("dream could not look for mail", { source: mailbox.kind, error: String(error) });
    }
  }
  return false;
}

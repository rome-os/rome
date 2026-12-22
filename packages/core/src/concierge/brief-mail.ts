// The mail of a scheduled brief, read live from each mailbox its owner has in
// their briefs. Following adds two marks and no content: what was told, and
// what its triage ignored. Contract: docs/architecture/concierge-briefs.md.

import type { PullSource } from "../connections/pull-actions.js";
import type { Item, Pull, PullRef } from "../connections/pull.js";
import type { ConciergeFollowItemsRepository } from "../db/repositories/concierge-follow-items.js";
import type { SettingsRepository } from "../db/repositories/settings.js";
import { createLogger } from "../logger.js";
import type { BriefContext } from "./brief.js";
import type { FollowSetting } from "./follow-settings.js";

const log = createLogger("concierge-brief");

const MINUTE = 60_000;
const DAY = 86_400_000;
/** How far back a brief reads: a mailbox no brief has read yet, and at most. */
const FIRST_READ_MS = DAY;
const MAX_BACK_MS = 14 * DAY;
/** Read again before where the last brief stopped, for mail a service lists late. */
const OVERLAP_MS = 5 * MINUTE;
/** One list page, or one group of reads, takes at most this long. */
const CALL_MS = 10_000;
const MAX_PAGES = 10;
const READ_AT_ONCE = 10;
/** The most mail one mailbox puts in a brief. */
const MAX_MAILS = 100;
/** The most told mail read again as evidence for a postponed question. */
const MAX_TOLD = 60;

/** Where a mailbox's next brief starts. The address is known even while the mailbox cannot be read. */
interface MailCursor {
  from: number;
  address?: string;
}
/** The cursors of an owner's mailboxes, by connection. */
const nextKey = (owner: string) => `conciergeBriefMailNext:${owner}`;

export interface BriefMailDeps {
  mailboxes(): Promise<PullSource[]>;
  pull(connectionId: string): Promise<Pull | null>;
  marks: Pick<ConciergeFollowItemsRepository, "marked" | "toldSince">;
  /** The owner's setting for a mailbox, or for any one of the source when no address is known. */
  follow(owner: string, source: string, address?: string): Promise<FollowSetting | undefined>;
  settings: Pick<SettingsRepository, "get" | "update">;
}

export interface BriefMailItem extends Item {
  /** The id Following knows it by, from its announcement. */
  eventId: string;
  connectionId: string;
  source: string;
  address: string;
}

/** A mailbox a brief does not cover, or not all of. */
export interface BriefMailGap {
  /** Absent when Rome could not tell which mailboxes there are. */
  connectionId?: string;
  source?: string;
  label: string;
  address?: string;
  /** From when its mail is not covered, epoch ms. */
  since?: number;
  why: "reconnect" | "unread" | "too-many";
}

/** What one brief read. It is read once, and only its marks are looked up again. */
export interface BriefMail {
  mails: BriefMailItem[];
  /** Mail told before, read when a question is postponed. */
  told: BriefMailItem[];
  gaps: BriefMailGap[];
  next: Record<string, MailCursor>;
}

/** A brief that could not read any mail, for a failure in Rome itself. No mailbox moves. */
export const unreadBriefMail = (): BriefMail => ({
  mails: [],
  told: [],
  gaps: [{ label: "Mail", why: "unread" }],
  next: {},
});

/** The id a mail's announcement has, which is how the watch of its service names it. */
const eventPrefix = (source: string, address: string) => `${source}:${address}:`;

async function readItems(pull: Pull, ids: readonly string[]): Promise<Item[]> {
  const items: Item[] = [];
  for (let start = 0; start < ids.length; start += READ_AT_ONCE) {
    const group = ids.slice(start, start + READ_AT_ONCE);
    for (const { item } of await pull.read(group, AbortSignal.timeout(CALL_MS))) items.push(item);
  }
  return items;
}

/** What is in the inbox now of what came in the window. */
async function listInbox(pull: Pull, since: number, until: number) {
  const refs = new Map<string, PullRef>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const listed = await pull.list({
      since,
      until,
      ...(cursor ? { cursor } : {}),
      signal: AbortSignal.timeout(CALL_MS),
    });
    for (const ref of listed.refs)
      if (ref.state.includes("not-in-inbox")) refs.delete(ref.id);
      else refs.set(ref.id, ref);
    if (!listed.next) return { refs, complete: true };
    cursor = listed.next;
  }
  return { refs, complete: false };
}

/**
 * Reads the mail that came in since the owner's last brief, without what was
 * told or ignored. A mailbox that cannot be read is a gap, never an empty one.
 */
export async function readBriefMail(
  deps: BriefMailDeps,
  context: BriefContext,
): Promise<BriefMail> {
  const mail: BriefMail = { mails: [], told: [], gaps: [], next: {} };
  const last = ((await deps.settings.get(nextKey(context.owner))) ?? {}) as Record<
    string,
    MailCursor
  >;
  const starts: Record<string, MailCursor> = {};
  // An evening brief held past midnight leaves the new day to the next one.
  const until = Math.min(context.now, context.daylightEnd ?? context.now);

  const readMailbox = async ({ connectionId, kind, label, account }: PullSource) => {
    let address = last[connectionId]?.address ?? account;
    let since = until - FIRST_READ_MS;
    let followed = 0;
    const gap = (why: BriefMailGap["why"]) =>
      mail.gaps.push({
        connectionId,
        source: kind,
        label,
        ...(address ? { address } : {}),
        since,
        why,
      });
    const startFor = (follow: FollowSetting) => {
      // Followed again since the last brief: what came in between was not followed.
      followed = follow.createdAt ?? 0;
      const from = Math.max(last[connectionId]?.from ?? until - FIRST_READ_MS, followed);
      since = Math.max(until - MAX_BACK_MS, from);
      starts[connectionId] = { from, address };
      mail.next[connectionId] = { from: since, address };
    };
    /** Out of the owner's briefs for now: what comes in meanwhile is not for a later one. */
    const passBy = () => {
      const kept = last[connectionId];
      if (kept) mail.next[connectionId] = { ...kept, from: Math.max(kept.from, until) };
    };
    try {
      const pull = await deps.pull(connectionId);
      const mailbox = await pull?.address(AbortSignal.timeout(CALL_MS));
      address = mailbox ?? address;
      const follow = await deps.follow(context.owner, kind, address);
      if (!follow) return passBy();
      startFor(follow);
      if (!pull || !mailbox) return void gap("reconnect");

      const prefix = eventPrefix(kind, mailbox);
      const { refs, complete } = await listInbox(
        pull,
        Math.max(since - OVERLAP_MS, followed),
        until,
      );
      const marked = await deps.marks.marked(
        context.owner,
        [...refs.keys()].map((id) => prefix + id),
      );
      const fresh = [...refs.values()].filter((ref) => !marked.has(prefix + ref.id));
      const wanted = fresh.slice(0, MAX_MAILS);
      const items = [
        ...wanted.flatMap((ref) => ref.item ?? []),
        ...(await readItems(
          pull,
          wanted.flatMap((ref) => (ref.item ? [] : ref.id)),
        )),
      ];
      const known = { connectionId, source: kind, address: mailbox };
      for (const item of items)
        if (item.at >= followed) mail.mails.push({ ...item, ...known, eventId: prefix + item.id });
      if (!complete || fresh.length > wanted.length) gap("too-many");
      mail.next[connectionId] = { from: Math.max(since, until), address };
      log.info("brief mail read", {
        source: kind,
        listed: refs.size,
        marked: marked.size,
        read: items.length,
        complete,
      });
    } catch (error) {
      log.warn("brief mail not read", {
        source: kind,
        error: error instanceof Error ? error.message : String(error),
      });
      const follow = await deps.follow(context.owner, kind, address);
      if (!follow) return passBy();
      startFor(follow);
      gap("unread");
    }
  };
  await Promise.all((await deps.mailboxes()).map(readMailbox));
  // Kept from the first try, so that the mail of a brief that fails is in the next one.
  if (Object.keys(starts).some((id) => last[id] === undefined))
    moveForward(deps, context.owner, starts);
  mail.mails.sort((a, b) => b.at - a.at);
  return mail;
}

/** Reads again the mail told since `since`, which may hold a deadline for a postponed question. */
export async function readToldMail(
  deps: BriefMailDeps,
  owner: string,
  since: number,
): Promise<BriefMailItem[]> {
  const told = await deps.marks.toldSince(owner, new Date(since), MAX_TOLD);
  if (told.length === 0) return [];
  const read: BriefMailItem[] = [];
  for (const { connectionId, kind } of await deps.mailboxes()) {
    try {
      const pull = await deps.pull(connectionId);
      const address = await pull?.address(AbortSignal.timeout(CALL_MS));
      if (!pull || !address || !(await deps.follow(owner, kind, address))) continue;
      const prefix = eventPrefix(kind, address);
      const ids = told.flatMap((id) => (id.startsWith(prefix) ? id.slice(prefix.length) : []));
      for (const item of await readItems(pull, ids))
        read.push({ ...item, eventId: prefix + item.id, connectionId, source: kind, address });
    } catch (error) {
      log.warn("told mail not read again", {
        source: kind,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return read;
}

/** The brief is settled: the next one starts where this one stopped. */
export async function briefMailSettled(
  deps: Pick<BriefMailDeps, "settings">,
  owner: string,
  mail: BriefMail,
): Promise<void> {
  moveForward(deps, owner, mail.next);
}

/** Two briefs may end in either order, so a mailbox never moves back. */
function moveForward(
  deps: Pick<BriefMailDeps, "settings">,
  owner: string,
  cursors: Record<string, MailCursor>,
): void {
  deps.settings.update(nextKey(owner), (stored) => {
    const kept = { ...(stored as Record<string, MailCursor> | null) };
    for (const [id, cursor] of Object.entries(cursors))
      if (cursor.from >= (kept[id]?.from ?? 0)) kept[id] = cursor;
    return kept;
  });
}

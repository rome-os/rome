// Gmail's mail as Items. A list gives only ids, so each message is read by
// itself, and more lists tell where it is. Contract: docs/architecture/pull.md.

import { gmailBody } from "../mail-body.js";
import {
  addressedTo,
  addressesIn,
  cleanText,
  headersOf,
  inWindow,
  mailBody,
  mailLabels,
  searchTerms,
  summaryOf,
} from "../mail-item.js";
import {
  PullFailed,
  PullOverLimit,
  type Item,
  type Pull,
  type PullAsk,
  type PullRef,
  type PullSearch,
} from "../pull.js";
import type { GmailResponse } from "./api.js";
import { FULL_MESSAGE_UNITS, MESSAGE_UNITS, type GmailUsage } from "./usage.js";

const BASE = "/gmail/v1/users/me";
/** As many as Gmail lists at once. */
const PAGE = 500;

/** The inbox comes first, then received mail that is outside it. The query each
 *  was found by tells its state, which a list of ids does not. */
const PLACES = {
  inbox: { q: "in:inbox", state: [] },
  elsewhere: { q: "-in:inbox -in:sent -in:drafts -in:chats", state: ["not-in-inbox"] },
} as const;

/** Everything a search looks through. Gmail leaves out spam and deleted mail by itself. */
const KEPT = "-in:drafts -in:chats";
const NOT_KEPT = ["DRAFT", "CHAT", "SPAM", "TRASH"];

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
};
/** Gmail escapes HTML in a snippet. */
const unescape = (text: unknown) =>
  typeof text === "string"
    ? text.replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity] ?? entity)
    : "";

interface Message {
  id?: string;
  threadId?: string;
  internalDate?: string;
  snippet?: string;
  payload?: Parameters<typeof gmailBody>[0] & { headers?: unknown };
}

function itemOf(id: string, message: Message, me: string, body: boolean): Item {
  const head = headersOf(message.payload?.headers);
  const from = head.get("from")?.trim();
  const [sender] = addressesIn(from);
  const read = body ? gmailBody(message.payload ?? {}) : undefined;
  return {
    id,
    version: "1",
    at: Number(message.internalDate),
    title: cleanText(head.get("subject")),
    summary: summaryOf(unescape(message.snippet)),
    ...(message.threadId
      ? { url: `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(message.threadId)}` }
      : {}),
    hints: {
      ...(from ? { from } : {}),
      addressedTo: addressedTo(me, addressesIn(head.get("to")), addressesIn(head.get("cc"))),
      byYou: sender === me,
      ...(message.threadId ? { thread: message.threadId } : {}),
      labels: mailLabels(sender, head),
    },
    ...(read ? { body: mailBody(read.text, read.attachments) } : {}),
  };
}

/** Gmail answers 403 both for a limit and for a missing permission. */
function overLimit({ status, data }: GmailResponse): boolean {
  if (status === 429) return true;
  const errors = (data as { error?: { errors?: { reason?: unknown }[] } } | null)?.error?.errors;
  return (
    status === 403 &&
    Array.isArray(errors) &&
    errors.some(({ reason }) => /^(?:userR|r)ateLimitExceeded$/.test(String(reason)))
  );
}

export function gmailPull(
  request: (
    path: string,
    query: Record<string, string | number> | undefined,
    signal: AbortSignal,
    /** Its units are in `usage` already. */
    counted?: boolean,
  ) => Promise<GmailResponse>,
  usage: GmailUsage,
): Pull {
  const get = async <T>(
    path: string,
    query: Record<string, string | number> | undefined,
    signal: AbortSignal,
    counted?: boolean,
  ): Promise<T | null> => {
    const response = await request(BASE + path, query, signal, counted);
    if (response.status === 404) return null;
    if (overLimit(response)) throw new PullOverLimit("Gmail");
    if (response.status !== 200) throw new PullFailed("Gmail", response.status);
    return response.data as T;
  };
  let address: string | undefined;
  const me = async (signal: AbortSignal) =>
    (address ??= (
      await get<{ emailAddress: string }>("/profile", undefined, signal)
    )?.emailAddress.toLowerCase());
  const refOf = (id: string, inInbox: boolean, sent: boolean): PullRef => ({
    id,
    version: "1",
    state: [...(inInbox ? [] : ["not-in-inbox"]), ...(sent ? ["sent"] : [])],
  });

  /** The conversation newest first, with where each mail is. */
  const conversation = async (
    { thread = "", ...window }: PullSearch,
    signal: AbortSignal,
  ): Promise<PullRef[]> => {
    const found = await get<{
      messages?: { id: string; labelIds?: string[]; internalDate: string }[];
    }>(
      `/threads/${encodeURIComponent(thread)}`,
      { format: "minimal", fields: "messages(id,labelIds,internalDate)" },
      signal,
    );
    return (found?.messages ?? [])
      .filter(
        ({ labelIds = [], internalDate }) =>
          inWindow(Number(internalDate), window) &&
          !labelIds.some((label) => NOT_KEPT.includes(label)),
      )
      .map(({ id, labelIds = [] }) =>
        refOf(id, labelIds.includes("INBOX"), labelIds.includes("SENT")),
      )
      .reverse();
  };

  /** The newest matches up to `cursor`'s own second, with where each mail is. */
  const matches = async (
    { words, from, since, until }: PullSearch,
    { cursor, signal }: PullAsk,
  ): Promise<{ refs: PullRef[]; more: boolean }> => {
    let before = until === undefined ? undefined : Math.floor(until / 1000);
    if (cursor) {
      const last = await get<Message>(
        `/messages/${encodeURIComponent(cursor)}`,
        { format: "minimal" },
        signal,
      );
      if (!last) throw new PullFailed("Gmail", 404);
      before = Math.floor(Number(last.internalDate) / 1000) + 1;
    }
    const q = [
      words && searchTerms(words),
      from && `from:(${searchTerms(from)})`,
      KEPT,
      // Gmail leaves out the second `after` names, and finds nothing after 0.
      since && since >= 2000 && `after:${Math.floor(since / 1000) - 1}`,
      before !== undefined && `before:${before}`,
    ]
      .filter(Boolean)
      .join(" ");
    const listed = async (place: string) => {
      const page = await get<{ messages?: { id: string }[]; nextPageToken?: string }>(
        "/messages",
        { q: place + q, maxResults: PAGE },
        signal,
      );
      if (!page) throw new PullFailed("Gmail", 404);
      return { ids: (page.messages ?? []).map(({ id }) => id), more: !!page.nextPageToken };
    };
    // The newest 500 in the inbox hold every inbox mail among the newest 500 of
    // all, and the same goes for sent mail.
    const [all, inbox, sent] = await Promise.all([
      listed(""),
      listed("in:inbox "),
      listed("in:sent "),
    ]);
    const [inInbox, isSent] = [new Set(inbox.ids), new Set(sent.ids)];
    return {
      refs: all.ids.map((id) => refOf(id, inInbox.has(id), isSent.has(id))),
      more: all.more,
    };
  };

  return {
    async list(ask) {
      const { limit = PAGE, cursor, signal } = ask;
      if (ask.find) {
        const { refs, more } = ask.find.thread
          ? { refs: await conversation(ask.find, signal), more: false }
          : await matches(ask.find, ask);
        const start = cursor ? refs.findIndex(({ id }) => id === cursor) + 1 : 0;
        const page = refs.slice(start, start + limit);
        const next = more || refs.length > start + limit ? page.at(-1)?.id : undefined;
        return { refs: page, ...(next ? { next } : {}) };
      }
      const { since, until } = ask;
      const [, name = "inbox", pageToken] = /^(inbox|elsewhere):(.*)$/.exec(cursor ?? "") ?? [];
      const place = PLACES[name as keyof typeof PLACES];
      const page = await get<{ messages?: { id: string }[]; nextPageToken?: string }>(
        "/messages",
        {
          // Gmail leaves out the second `after` names.
          q: `${place.q} after:${Math.floor(since / 1000) - 1} before:${Math.floor(until / 1000)}`,
          maxResults: Math.min(limit, PAGE),
          ...(pageToken ? { pageToken } : {}),
        },
        signal,
      );
      if (!page) throw new PullFailed("Gmail", 404);
      const next = page.nextPageToken
        ? `${name}:${page.nextPageToken}`
        : name === "inbox"
          ? "elsewhere:"
          : undefined;
      return {
        refs: (page.messages ?? []).map(({ id }) => ({
          id,
          version: "1",
          state: [...place.state],
        })),
        ...(next ? { next } : {}),
      };
    },

    async read(ids, signal, { body = false } = {}) {
      // All at once, so that another background read sees the whole of this one.
      usage.add(ids.length * (body ? FULL_MESSAGE_UNITS : MESSAGE_UNITS));
      const mine = (await me(signal)) ?? "";
      const items: Item[] = [];
      for (const id of ids) {
        const message = await get<Message>(
          `/messages/${encodeURIComponent(id)}`,
          { format: body ? "full" : "metadata" },
          signal,
          true,
        );
        if (message) items.push(itemOf(id, message, mine, body));
      }
      return items;
    },

    backgroundWaitMs: (count, { body = false } = {}) =>
      usage.waitMs(count * (body ? FULL_MESSAGE_UNITS : MESSAGE_UNITS)),
  };
}

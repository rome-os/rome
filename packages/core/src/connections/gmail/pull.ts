// Gmail's mail as Items. A list gives only ids, so each message is read by
// itself. Contract: docs/architecture/pull.md.

import { Effect } from "effect";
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
  type Puller,
  type PullerAsk,
  type PullPage,
  type PullRead,
  type PullRef,
  type PullSearch,
} from "../pull.js";
import type { GmailResponse, Mailbox } from "./api.js";
import { FULL_MESSAGE_UNITS, MESSAGE_UNITS } from "./usage.js";

const BASE = "/gmail/v1/users/me";
/** As many as Gmail lists at once. */
const PAGE = 500;
/** A search reads each match, and Gmail refuses too many calls at the same time. */
const SEARCH_PAGE = 100;
const AT_ONCE = 10;

/** The inbox comes first, then received mail that is outside it. The query each
 *  was found by tells its state, which a list of ids does not. */
const PLACES = {
  inbox: { q: "in:inbox", state: [] },
  elsewhere: { q: "-in:inbox -in:sent -in:drafts -in:chats", state: ["not-in-inbox"] },
} as const;

/** What Gmail's labels say of a mail's state. */
const LABEL_STATES: Record<string, string> = {
  CATEGORY_PROMOTIONS: "promotions",
  CATEGORY_SOCIAL: "social",
  CATEGORY_FORUMS: "forums",
  CATEGORY_UPDATES: "updates",
  SENT: "sent",
  SPAM: "spam",
  TRASH: "deleted",
};
const stateOf = (labelIds: string[]) => [
  ...(labelIds.includes("INBOX") ? [] : ["not-in-inbox"]),
  ...labelIds.flatMap((label) => LABEL_STATES[label] ?? []),
];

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
  labelIds?: string[];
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

export function gmailPull(mailbox: Pick<Mailbox, "read" | "usage">): Puller {
  const { usage } = mailbox;
  const get = <T>(
    path: string,
    query?: Record<string, string | number>,
    /** Its units are in `usage` already. */
    counted?: boolean,
  ): Effect.Effect<T | null, Error> =>
    Effect.flatMap(mailbox.read(BASE + path, query, counted), (response) => {
      if (response.status === 404) return Effect.succeed(null);
      if (overLimit(response)) return Effect.fail(new PullOverLimit("Gmail"));
      if (response.status !== 200) return Effect.fail(new PullFailed("Gmail", response.status));
      return Effect.succeed(response.data as T);
    });
  let address: string | undefined;
  const me = Effect.gen(function* () {
    address ??= (yield* get<{ emailAddress: string }>("/profile"))?.emailAddress.toLowerCase();
    return address;
  });
  /** A match with its content and where it is, or nothing when nobody kept it. */
  const matchOf = (message: Message, mine: string, find: PullSearch): PullRef[] => {
    const { id = "", labelIds = [], internalDate } = message;
    if (!inWindow(Number(internalDate), find) || labelIds.some((label) => NOT_KEPT.includes(label)))
      return [];
    return [{ id, version: "1", state: stateOf(labelIds), item: itemOf(id, message, mine, false) }];
  };

  const search = Effect.fnUntraced(function* (
    find: PullSearch,
    { limit = SEARCH_PAGE, cursor }: PullerAsk,
  ): Effect.fn.Return<PullPage, Error> {
    const mine = (yield* me) ?? "";
    if (find.thread) {
      const thread = yield* get<{ messages?: Message[] }>(
        `/threads/${encodeURIComponent(find.thread)}`,
        { format: "metadata" },
      );
      const mails = (thread?.messages ?? [])
        .flatMap((message) => matchOf(message, mine, find))
        .reverse();
      const start = Number(cursor ?? 0);
      const end = start + limit;
      return {
        refs: mails.slice(start, end),
        ...(end < mails.length ? { next: String(end) } : {}),
      };
    }
    const { words, from, since, until } = find;
    const q = [
      words && searchTerms(words),
      from && `from:(${searchTerms(from)})`,
      KEPT,
      // Gmail leaves out the second `after` names, and finds nothing after 0.
      since && since >= 2000 && `after:${Math.floor(since / 1000) - 1}`,
      until !== undefined && `before:${Math.floor(until / 1000)}`,
    ]
      .filter(Boolean)
      .join(" ");
    const page = yield* get<{ messages?: { id: string }[]; nextPageToken?: string }>("/messages", {
      q,
      maxResults: Math.min(limit, SEARCH_PAGE),
      ...(cursor ? { pageToken: cursor } : {}),
    });
    if (!page) return yield* Effect.fail(new PullFailed("Gmail", 404));
    // The first that fails ends the others.
    const messages = yield* Effect.forEach(
      page.messages ?? [],
      ({ id }) => get<Message>(`/messages/${encodeURIComponent(id)}`, { format: "metadata" }),
      { concurrency: AT_ONCE },
    );
    return {
      refs: messages.flatMap((message) => (message ? matchOf(message, mine, find) : [])),
      ...(page.nextPageToken ? { next: page.nextPageToken } : {}),
    };
  });

  return {
    address: () =>
      Effect.flatMap(me, (mine) =>
        mine ? Effect.succeed(mine) : Effect.fail(new PullFailed("Gmail", 404)),
      ),

    list: Effect.fnUntraced(function* (ask): Effect.fn.Return<PullPage, Error> {
      const { limit = PAGE, cursor } = ask;
      if (ask.find) return yield* search(ask.find, ask);
      const { since, until } = ask;
      const [, name = "inbox", pageToken] = /^(inbox|elsewhere):(.*)$/.exec(cursor ?? "") ?? [];
      const place = PLACES[name as keyof typeof PLACES];
      const page = yield* get<{ messages?: { id: string }[]; nextPageToken?: string }>(
        "/messages",
        {
          // Gmail leaves out the second `after` names.
          q: `${place.q} after:${Math.floor(since / 1000) - 1} before:${Math.floor(until / 1000)}`,
          maxResults: Math.min(limit, PAGE),
          ...(pageToken ? { pageToken } : {}),
        },
      );
      if (!page) return yield* Effect.fail(new PullFailed("Gmail", 404));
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
    }),

    read: Effect.fnUntraced(function* (
      ids,
      { body = false } = {},
    ): Effect.fn.Return<PullRead[], Error> {
      // All at once, so that another background read sees the whole of this one.
      usage.add(ids.length * (body ? FULL_MESSAGE_UNITS : MESSAGE_UNITS));
      const mine = (yield* me) ?? "";
      const found: PullRead[] = [];
      for (const id of ids) {
        const message = yield* get<Message>(
          `/messages/${encodeURIComponent(id)}`,
          { format: body ? "full" : "metadata" },
          true,
        );
        if (!message) continue;
        const state = stateOf(message.labelIds ?? []);
        found.push({ id, version: "1", state, item: itemOf(id, message, mine, body) });
      }
      return found;
    }),

    backgroundWaitMs: (count, { body = false } = {}) =>
      usage.waitMs(count * (body ? FULL_MESSAGE_UNITS : MESSAGE_UNITS)),
  };
}

// Outlook's mail as Items. Graph lists messages with their content, so a list
// needs no reads after it. Contract: docs/architecture/pull.md.

import { Effect } from "effect";
import { mailHtmlToText } from "../mail-body.js";
import {
  addressedTo,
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
  type PullPage,
  type PullRead,
  type PullSearch,
} from "../pull.js";
import { outlookSenderAddress, type Mailbox } from "./api.js";

const BASE = "/v1.0/me";
/** Graph may time out on larger pages of messages with their headers. */
const PAGE = 100;
const SELECT = [
  "id",
  "conversationId",
  "parentFolderId",
  "receivedDateTime",
  "subject",
  "from",
  "sender",
  "toRecipients",
  "ccRecipients",
  "bodyPreview",
  "webLink",
  "isDraft",
  "inferenceClassification",
  "internetMessageHeaders",
].join(",");
/** What a folder says of its mail's state. */
const FOLDER_STATES = { sentitems: "sent", deleteditems: "deleted", junkemail: "spam" };
/** Graph ends a `$search` here, without a word:
 *  https://learn.microsoft.com/en-us/graph/search-query-parameter */
const SEARCH_MAX = 1000;
const DAY_MS = 24 * 60 * 60_000;

type Query = Record<string, string>;
interface Recipient {
  emailAddress?: { name?: string; address?: string };
}
interface Message {
  id: string;
  conversationId?: string;
  parentFolderId?: string;
  receivedDateTime: string;
  subject?: string;
  from?: Recipient;
  sender?: Recipient;
  toRecipients?: Recipient[];
  ccRecipients?: Recipient[];
  bodyPreview?: string;
  webLink?: string;
  isDraft?: boolean;
  inferenceClassification?: string;
  internetMessageHeaders?: unknown;
  body?: { contentType?: string; content?: string };
}

const addressOf = (recipient: Recipient | undefined) =>
  recipient?.emailAddress?.address?.trim().toLowerCase();
const addressesOf = (recipients: Recipient[] | undefined) =>
  (recipients ?? []).map(addressOf).filter((address) => address !== undefined);

/** `Name <address>`, as a mail header names a person. */
function personOf(recipient: Recipient | undefined): string | undefined {
  const name = recipient?.emailAddress?.name?.trim();
  const address = recipient?.emailAddress?.address?.trim();
  if (name && address && name.toLowerCase() !== address.toLowerCase())
    return `${name} <${address}>`;
  return address || name || undefined;
}

function itemOf(message: Message, me: string, body: boolean): Item {
  const from = message.from ?? message.sender;
  const sender = addressOf(from);
  const person = personOf(from);
  const { contentType, content = "" } = message.body ?? {};
  return {
    id: message.id,
    version: "1",
    at: Date.parse(message.receivedDateTime),
    title: cleanText(message.subject),
    summary: summaryOf(message.bodyPreview),
    ...(message.webLink?.startsWith("https://") ? { url: message.webLink } : {}),
    hints: {
      ...(person ? { from: person } : {}),
      addressedTo: addressedTo(
        me,
        addressesOf(message.toRecipients),
        addressesOf(message.ccRecipients),
      ),
      byYou: sender === me,
      ...(message.conversationId ? { thread: message.conversationId } : {}),
      labels: mailLabels(sender, headersOf(message.internetMessageHeaders)),
    },
    ...(body
      ? {
          body: mailBody(
            contentType?.toLowerCase() === "html" ? mailHtmlToText(content) : content,
            // Graph lists attachments apart from the message, and Rome may not ask for them.
            [],
          ),
        }
      : {}),
  };
}

const secondOf = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString();
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Graph takes no `$filter` beside a `$search`, and the search knows only days, in
 *  the mailbox's own time zone. So it asks for a day more on each side. */
function queryOf({ words, from, thread, since, until }: PullSearch): Query {
  if (words || from) {
    // Side by side, two bounds on one property would mean either of them.
    const search = [
      words && `(${searchTerms(words)})`,
      from && `from:(${searchTerms(from)})`,
      since !== undefined && `received>=${dayOf(since - DAY_MS)}`,
      until !== undefined && `received<=${dayOf(until + DAY_MS)}`,
    ]
      .filter(Boolean)
      .join(" AND ");
    return { $search: `"${search.replaceAll('"', '\\"')}"` };
  }
  return {
    // Graph sorts only by what it filters on first.
    $filter: [
      `receivedDateTime ge ${secondOf(since ?? 0)}`,
      until !== undefined && `receivedDateTime lt ${secondOf(until)}`,
      thread && `conversationId eq '${thread.replaceAll("'", "''")}'`,
    ]
      .filter(Boolean)
      .join(" and "),
    $orderby: "receivedDateTime desc",
  };
}

export function outlookPull(mailbox: Pick<Mailbox, "read">): Puller {
  const get = <T>(path: string, query: Query): Effect.Effect<T | null, Error> =>
    Effect.flatMap(mailbox.read(BASE + path, query), ({ status, data }) => {
      if (status === 404) return Effect.succeed(null);
      if (status === 429) return Effect.fail(new PullOverLimit("Outlook"));
      if (status !== 200) return Effect.fail(new PullFailed("Outlook", status));
      return Effect.succeed(data as T);
    });
  let address: string | null = null;
  const me = Effect.gen(function* () {
    address ??= outlookSenderAddress(yield* get("", {}));
    return address ?? "";
  });
  // A folder's id never changes. One the mailbox lacks has none.
  let folders: { inbox: string; states: Map<string, string> } | undefined;
  const readFolders = Effect.gen(function* () {
    const idOf = (name: string) =>
      Effect.map(get<{ id: string }>(`/mailFolders/${name}`, { $select: "id" }), (it) => it?.id);
    // Graph takes four requests at a time from a mailbox, so these go in turn.
    const inbox = yield* idOf("inbox");
    if (!inbox) return yield* Effect.fail(new PullFailed("Outlook", 404));
    const states = new Map<string, string>();
    for (const [name, state] of Object.entries(FOLDER_STATES)) {
      const id = yield* idOf(name);
      if (id) states.set(id, state);
    }
    return { inbox, states };
  });
  const reader = Effect.gen(function* () {
    const mine = yield* me;
    const { inbox, states } = (folders ??= yield* readFolders);
    return (message: Message, body: boolean): PullRead => {
      const { id, parentFolderId = "", inferenceClassification } = message;
      const state = [
        ...(parentFolderId === inbox ? [] : ["not-in-inbox"]),
        ...(states.has(parentFolderId) ? [states.get(parentFolderId)!] : []),
        // Outlook's Focused Inbox put it under Other.
        ...(inferenceClassification === "other" ? ["not-focused"] : []),
      ];
      return { id, version: "1", state, item: itemOf(message, mine, body) };
    };
  });

  return {
    address: () =>
      Effect.flatMap(me, (mine) =>
        mine ? Effect.succeed(mine) : Effect.fail(new PullFailed("Outlook", 404)),
      ),

    list: Effect.fnUntraced(function* (ask): Effect.fn.Return<PullPage, Error> {
      const { limit = PAGE, cursor } = ask;
      const toRead = yield* reader;
      const listed = ({ state, item }: PullRead) =>
        !state.includes("deleted") &&
        !state.includes("spam") &&
        (ask.find ? inWindow(item.at, ask.find) : !state.includes("sent"));
      // The cursor is Graph's own, with how many matches the pages before it held.
      const rest = new URLSearchParams(cursor);
      const before = Number(rest.get("seen"));
      rest.delete("seen");
      const page = yield* get<{ value?: Message[]; "@odata.nextLink"?: string }>(
        "/messages",
        cursor
          ? Object.fromEntries(rest)
          : {
              $select: SELECT,
              ...queryOf(ask.find ?? ask),
              $top: String(Math.min(limit, PAGE)),
            },
      );
      // Graph also answers 404 for a whole mailbox it cannot serve.
      if (!page) return yield* Effect.fail(new PullFailed("Outlook", 404));
      const link = page["@odata.nextLink"];
      const next = link ? new URL(link).searchParams : undefined;
      const seen = before + (page.value?.length ?? 0);
      next?.set("seen", String(seen));
      const searched = ask.find?.words || ask.find?.from;
      return {
        refs: (page.value ?? [])
          .filter(({ isDraft }) => !isDraft)
          .map((message) => toRead(message, false))
          .filter(listed),
        ...(next ? { next: next.toString() } : {}),
        ...(searched && !next && seen >= SEARCH_MAX ? { cutOff: true } : {}),
      };
    }),

    read: Effect.fnUntraced(function* (
      ids,
      { body = false } = {},
    ): Effect.fn.Return<PullRead[], Error> {
      const toRead = yield* reader;
      const found: PullRead[] = [];
      for (const id of ids) {
        const message = yield* get<Message>(`/messages/${encodeURIComponent(id)}`, {
          $select: body ? `${SELECT},body` : SELECT,
        });
        if (message && !message.isDraft) found.push(toRead(message, body));
      }
      return found;
    }),
  };
}

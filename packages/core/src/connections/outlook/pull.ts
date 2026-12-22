// Outlook's mail as Items. Graph lists messages with their content, so a list
// needs no reads after it. Contract: docs/architecture/pull.md.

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
  type Pull,
  type PullRead,
  type PullSearch,
} from "../pull.js";
import type { OutlookResponse } from "./api.js";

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

export function outlookPull(
  request: (path: string, query: Query, signal: AbortSignal) => Promise<OutlookResponse>,
  senderAddress: (profile: unknown) => string | null,
): Pull {
  const get = async <T>(path: string, query: Query, signal: AbortSignal): Promise<T | null> => {
    const response = await request(BASE + path, query, signal);
    if (response.status === 404) return null;
    if (response.status === 429) throw new PullOverLimit("Outlook");
    if (response.status !== 200) throw new PullFailed("Outlook", response.status);
    return response.data as T;
  };
  let address: string | null = null;
  const me = async (signal: AbortSignal) =>
    (address ??= senderAddress(await get("", {}, signal))) ?? "";
  // A folder's id never changes. One the mailbox lacks has none.
  let folders: { inbox: string; states: Map<string, string> } | undefined;
  const readFolders = async (signal: AbortSignal) => {
    const idOf = async (name: string) =>
      (await get<{ id: string }>(`/mailFolders/${name}`, { $select: "id" }, signal))?.id;
    // Graph takes four requests at a time from a mailbox, so these go in turn.
    const inbox = await idOf("inbox");
    if (!inbox) throw new PullFailed("Outlook", 404);
    const states = new Map<string, string>();
    for (const [name, state] of Object.entries(FOLDER_STATES)) {
      const id = await idOf(name);
      if (id) states.set(id, state);
    }
    return { inbox, states };
  };
  const readOf = async (
    signal: AbortSignal,
  ): Promise<(message: Message, body: boolean) => PullRead> => {
    const mine = await me(signal);
    const { inbox, states } = (folders ??= await readFolders(signal));
    return (message, body) => {
      const { id, parentFolderId = "", inferenceClassification } = message;
      const state = [
        ...(parentFolderId === inbox ? [] : ["not-in-inbox"]),
        ...(states.has(parentFolderId) ? [states.get(parentFolderId)!] : []),
        // Outlook's Focused Inbox put it under Other.
        ...(inferenceClassification === "other" ? ["not-focused"] : []),
      ];
      return { id, version: "1", state, item: itemOf(message, mine, body) };
    };
  };

  return {
    async address(signal) {
      const mine = await me(signal);
      if (!mine) throw new PullFailed("Outlook", 404);
      return mine;
    },

    async list(ask) {
      const { limit = PAGE, cursor, signal } = ask;
      const toRead = await readOf(signal);
      const listed = ({ state, item }: PullRead) =>
        !state.includes("deleted") &&
        !state.includes("spam") &&
        (ask.find ? inWindow(item.at, ask.find) : !state.includes("sent"));
      // The cursor is Graph's own, with how many matches the pages before it held.
      const rest = new URLSearchParams(cursor);
      const before = Number(rest.get("seen"));
      rest.delete("seen");
      const page = await get<{ value?: Message[]; "@odata.nextLink"?: string }>(
        "/messages",
        cursor
          ? Object.fromEntries(rest)
          : {
              $select: SELECT,
              ...queryOf(ask.find ?? ask),
              $top: String(Math.min(limit, PAGE)),
            },
        signal,
      );
      // Graph also answers 404 for a whole mailbox it cannot serve.
      if (!page) throw new PullFailed("Outlook", 404);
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
    },

    async read(ids, signal, { body = false } = {}) {
      const toRead = await readOf(signal);
      const found: PullRead[] = [];
      for (const id of ids) {
        const message = await get<Message>(
          `/messages/${encodeURIComponent(id)}`,
          { $select: body ? `${SELECT},body` : SELECT },
          signal,
        );
        if (message && !message.isDraft) found.push(toRead(message, body));
      }
      return found;
    },
  };
}

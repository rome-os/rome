// Outlook's mail as Items. Graph lists messages with their content, so a list
// needs no reads after it. Contract: docs/architecture/pull.md.

import { mailHtmlToText } from "../mail-body.js";
import {
  addressedTo,
  cleanText,
  headersOf,
  mailBody,
  mailLabels,
  summaryOf,
} from "../mail-item.js";
import { PullFailed, PullOverLimit, type Item, type Pull } from "../pull.js";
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
/** Folders whose mail is not received mail anyone kept. */
const LEFT_OUT = ["sentitems", "deleteditems", "junkemail"];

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
  let folders: { inbox: string; leftOut: (string | undefined)[] } | undefined;
  const readFolders = async (signal: AbortSignal) => {
    const idOf = async (name: string) =>
      (await get<{ id: string }>(`/mailFolders/${name}`, { $select: "id" }, signal))?.id;
    // Graph takes four requests at a time from a mailbox, so these go in turn.
    const inbox = await idOf("inbox");
    if (!inbox) throw new PullFailed("Outlook", 404);
    const leftOut: (string | undefined)[] = [];
    for (const name of LEFT_OUT) leftOut.push(await idOf(name));
    return { inbox, leftOut };
  };

  return {
    async list({ since, until, limit = PAGE, cursor, signal }) {
      const at = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString();
      const mine = await me(signal);
      const { inbox, leftOut } = (folders ??= await readFolders(signal));
      const page = await get<{ value?: Message[]; "@odata.nextLink"?: string }>(
        "/messages",
        cursor
          ? Object.fromEntries(new URLSearchParams(cursor))
          : {
              $select: SELECT,
              $filter: `receivedDateTime ge ${at(since)} and receivedDateTime lt ${at(until)}`,
              $orderby: "receivedDateTime desc",
              $top: String(Math.min(limit, PAGE)),
            },
        signal,
      );
      // Graph also answers 404 for a whole mailbox it cannot serve.
      if (!page) throw new PullFailed("Outlook", 404);
      const next = page["@odata.nextLink"];
      return {
        refs: (page.value ?? [])
          .filter((message) => !message.isDraft && !leftOut.includes(message.parentFolderId))
          .map((message) => ({
            id: message.id,
            version: "1",
            state: [
              ...(message.parentFolderId === inbox ? [] : ["not-in-inbox"]),
              // Outlook's Focused Inbox put it under Other.
              ...(message.inferenceClassification === "other" ? ["not-focused"] : []),
            ],
            item: itemOf(message, mine, false),
          })),
        ...(next ? { next: new URL(next).search.slice(1) } : {}),
      };
    },

    async read(ids, signal, { body = false } = {}) {
      const mine = await me(signal);
      const items: Item[] = [];
      for (const id of ids) {
        const message = await get<Message>(
          `/messages/${encodeURIComponent(id)}`,
          { $select: body ? `${SELECT},body` : SELECT },
          signal,
        );
        if (message && !message.isDraft) items.push(itemOf(message, mine, body));
      }
      return items;
    },
  };
}

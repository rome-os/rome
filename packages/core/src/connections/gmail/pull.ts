// Gmail's mail as Items. A list gives only ids, so each message is read by
// itself. Contract: docs/architecture/pull.md.

import { gmailBody } from "../mail-body.js";
import {
  addressedTo,
  addressesIn,
  cleanText,
  headersOf,
  mailBody,
  mailLabels,
  summaryOf,
} from "../mail-item.js";
import { PullFailed, PullOverLimit, type Item, type Pull } from "../pull.js";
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
  ) => Promise<GmailResponse>,
  usage: GmailUsage,
): Pull {
  const get = async <T>(
    path: string,
    query: Record<string, string | number> | undefined,
    signal: AbortSignal,
  ): Promise<T | null> => {
    const response = await request(BASE + path, query, signal);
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

  return {
    async list({ since, until, limit = PAGE, cursor, signal }) {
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
      const mine = (await me(signal)) ?? "";
      const items: Item[] = [];
      for (const id of ids) {
        const message = await get<Message>(
          `/messages/${encodeURIComponent(id)}`,
          { format: body ? "full" : "metadata" },
          signal,
        );
        if (message) items.push(itemOf(id, message, mine, body));
      }
      return items;
    },

    backgroundWaitMs: (count, { body = false } = {}) =>
      usage.waitMs(count * (body ? FULL_MESSAGE_UNITS : MESSAGE_UNITS)),
  };
}

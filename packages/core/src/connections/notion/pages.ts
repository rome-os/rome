// Which pages the guardian shared with Rome's Notion connection, for its
// Settings card. Notion names no list of the pages picked when connecting, so
// they are read from its search: every page and database the connection
// reaches, of which the shared ones are those whose parent it does not reach.
// https://developers.notion.com/reference/post-search

import type { Act } from "../types.js";
import { notionPageTitle, plainText, type NotionResponse } from "./api.js";

/** The pages and databases shared with a Notion connection. */
export interface NotionPages {
  /** The most recently edited shared pages' and databases' titles, at most
   *  {@link PAGES_SHOWN}; "" for an untitled one. */
  titles: string[];
  /** How many shared pages and databases Rome found. */
  count: number;
  /** Notion lists more than Rome reads, so there may be more than `count`. */
  more: boolean;
}

export interface NotionPagesOptions {
  now?: () => number;
  /** How long a listing waits on Notion before the card goes without it. */
  waitMs?: number;
}

/** How many shared pages the card names; it shows these and how many more. */
const PAGES_SHOWN = 3;
/** Notion's largest page of search results. */
const PAGE_SIZE = 100;
/** How many pages of results Rome reads. A workspace that shares more than
 *  this many pages, sub-pages included, shows "and more". */
const MAX_REQUESTS = 3;
/** How long a listing waits: the connections list waits on it. A read that
 *  takes longer still finishes, and the next look shows it; until then the
 *  last answer stands. */
const WAIT_MS = 2_000;
/** How long an answer stands. Short, as the guardian changes the shared pages
 *  by reconnecting, which keeps the connection's id, and Notion's search lags
 *  a page shared just now. */
const FRESH_MS = 15_000;

const bareId = (id: unknown) =>
  typeof id === "string" ? id.replace(/-/g, "").toLowerCase() : null;

type CallTool = NonNullable<Act["callTool"]>;

interface Found {
  id: string;
  parent: string | null;
  /** The parent is a block, such as a column, inside some page. */
  inBlock: boolean;
  title: string;
}

function found(result: unknown): Found | null {
  const value = result as {
    object?: unknown;
    id?: unknown;
    archived?: unknown;
    in_trash?: unknown;
    title?: unknown;
    parent?: Record<string, unknown> | null;
  } | null;
  if (value?.object !== "page" && value?.object !== "database") return null;
  const id = bareId(value.id);
  if (!id || value.archived === true || value.in_trash === true) return null;
  const type = typeof value.parent?.type === "string" ? value.parent.type : "";
  return {
    id,
    parent: type === "workspace" ? null : bareId(value.parent?.[type]),
    inBlock: type === "block_id",
    title: value.object === "page" ? notionPageTitle(value) : plainText(value.title),
  };
}

/** The shared ones among what the connection reaches: at the workspace's top,
 *  or under a page it does not reach. A page in a block, such as a column, is
 *  taken as inside a page it reaches, as reading the block's page would cost a
 *  call for each; when that leaves nothing, the pages in blocks are the shared
 *  ones, as the connection reaches no page they could be in. */
function shared(all: Found[]): Found[] {
  const reached = new Set(all.map((page) => page.id));
  const roots = all.filter(
    (page) => !page.inBlock && (page.parent === null || !reached.has(page.parent)),
  );
  return roots.length > 0 ? roots : all.filter((page) => page.inBlock);
}

async function listShared(callTool: CallTool): Promise<NotionPages | null> {
  const all: Found[] = [];
  let cursor: string | undefined;
  for (let request = 0; request < MAX_REQUESTS; request++) {
    const reply = await callTool("call", {
      method: "POST",
      path: "/v1/search",
      body: {
        page_size: PAGE_SIZE,
        // A steady order, so the names shown don't change between looks.
        sort: { direction: "descending", timestamp: "last_edited_time" },
        ...(cursor ? { start_cursor: cursor } : {}),
      },
    });
    if (reply.isError) return null;
    const body = (reply.structuredContent as NotionResponse).data as {
      results?: unknown;
      has_more?: unknown;
      next_cursor?: unknown;
    } | null;
    if (!Array.isArray(body?.results)) return null;
    for (const result of body.results) {
      const page = found(result);
      if (page) all.push(page);
    }
    cursor =
      body.has_more === true && typeof body.next_cursor === "string" ? body.next_cursor : undefined;
    if (!cursor) break;
  }
  const roots = shared(all);
  return {
    titles: roots.slice(0, PAGES_SHOWN).map((page) => page.title),
    count: roots.length,
    more: cursor !== undefined,
  };
}

/**
 * Returns a reader of a Notion connection's shared pages, asked of Notion
 * through the connection's own tool and kept 15 seconds per connection. A
 * listing waits at most 2 seconds; when Notion is slow or fails, it answers
 * the connection's last answer. A failed read is not kept, so the next look
 * asks again. A
 * refused token reaches the connection as any other call's would.
 */
export function notionPages(
  options: NotionPagesOptions = {},
): (connection: { id: string; act: Act | null }) => Promise<NotionPages | null> {
  const now = options.now ?? Date.now;
  const waitMs = options.waitMs ?? WAIT_MS;
  const kept = new Map<string, { at: number; pages: Promise<NotionPages | null> }>();
  // Each connection's last answer, shown while a newer read is slow or fails.
  const last = new Map<string, NotionPages>();

  function read(id: string, callTool: CallTool): Promise<NotionPages | null> {
    const entry = kept.get(id);
    if (entry) return entry.pages;
    const pages = listShared(callTool).catch(() => null);
    const fresh = { at: now(), pages };
    kept.set(id, fresh);
    void pages.then((answer) => {
      // A read a newer one replaced changes nothing.
      if (kept.get(id) !== fresh) return;
      if (answer) last.set(id, answer);
      else kept.delete(id);
    });
    return pages;
  }

  return async ({ id, act }) => {
    for (const [key, entry] of kept) if (now() - entry.at >= FRESH_MS) kept.delete(key);
    if (!act?.callTool) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), waitMs);
    });
    try {
      return (await Promise.race([read(id, act.callTool), late])) ?? last.get(id) ?? null;
    } finally {
      clearTimeout(timer);
    }
  };
}

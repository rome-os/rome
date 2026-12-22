import { Effect } from "effect";
import { z } from "zod";
import { CredentialRejected } from "../errors.js";
import { promised } from "../promised.js";
import type { Actor, Credential, SecretRecord } from "../types.js";

const NOTION_ORIGIN = "https://api.notion.com";

/** The version Rome sends when a caller names none, and for approved writes.
 *  Callers that need newer endpoints (data sources) name their own. */
export const NOTION_DEFAULT_VERSION = "2022-06-28";

// Notion ids are UUIDs, with or without dashes.
const ID =
  "(?:[0-9a-fA-F]{32}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})";
const notionId = z.string().regex(new RegExp(`^${ID}$`));
// A page property id as Notion encodes it in a path, e.g. `title` or `%3AUPp`.
// No dots or slashes, encoded (`%2e`, `%2f`) or not, so it can't climb out of
// the property path.
const PROPERTY = "(?:[A-Za-z0-9_~-]|%(?![2][EeFf])[0-9A-Fa-f]{2})+";

/** Whether a call only reads, or changes the guardian's pages in an ordinary
 *  way the integration's own permissions already allow. */
type NotionCallKind = "read" | "edit";

interface AllowedCall {
  method: "GET" | "POST" | "PATCH";
  path: RegExp;
  kind: NotionCallKind;
  /** The body keys that would trash or erase content: they need an approved
   *  write instead. */
  guardedBody?: readonly string[];
}

const route = (pattern: string) => new RegExp(`^/v1${pattern}$`);

// Everything else (deleting blocks, comments, moving pages, schema changes,
// file uploads, other hosts) is refused. Trash and comments go through
// core:notion_write, which needs the guardian's approval.
const ALLOWED_CALLS: readonly AllowedCall[] = [
  { method: "POST", path: route("/search"), kind: "read" },
  { method: "GET", path: route(`/users(?:/me|/${ID})?`), kind: "read" },
  { method: "GET", path: route(`/pages/${ID}(?:/properties/${PROPERTY})?`), kind: "read" },
  { method: "GET", path: route(`/blocks/${ID}(?:/children)?`), kind: "read" },
  { method: "GET", path: route(`/(?:databases|data_sources)/${ID}`), kind: "read" },
  { method: "POST", path: route(`/(?:databases|data_sources)/${ID}/query`), kind: "read" },
  { method: "GET", path: route(`/comments(?:/${ID})?`), kind: "read" },
  { method: "POST", path: route("/pages"), kind: "edit" },
  {
    method: "PATCH",
    path: route(`/pages/${ID}`),
    kind: "edit",
    guardedBody: ["archived", "in_trash", "is_archived", "erase_content"],
  },
  { method: "PATCH", path: route(`/blocks/${ID}/children`), kind: "edit" },
  {
    method: "PATCH",
    path: route(`/blocks/${ID}`),
    kind: "edit",
    guardedBody: ["archived", "in_trash", "is_archived"],
  },
];

const queryKeys = ["start_cursor", "page_size", "block_id", "filter_properties"] as const;
const queryValue = z.union([z.string(), z.number(), z.boolean()]);

export const notionCallSchema = z
  .object({
    path: z.string(),
    // DELETE parses so a delete can be pointed at core:notion_write.
    method: z.enum(["GET", "POST", "PATCH", "DELETE"]),
    query: z.partialRecord(z.enum(queryKeys), queryValue).optional(),
    body: z.record(z.string(), z.unknown()).optional(),
    // Only the API version may be chosen; no other header reaches Notion.
    headers: z
      .object({ "Notion-Version": z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })
      .strict()
      .optional(),
    host: z.literal("api.notion.com").optional(),
  })
  .strict();
export type NotionCallInput = z.infer<typeof notionCallSchema>;

/** Why a well-formed call is refused, or the kind of call it is. */
export type NotionCallCheck =
  | { ok: true; kind: NotionCallKind }
  | { ok: false; reason: "approval_required" | "not_allowed" };

/** Match a call against the allowlist. A trash or erase in the body of an
 *  otherwise ordinary edit needs approval, as does every comment and delete. */
export function checkNotionCall(input: NotionCallInput): NotionCallCheck {
  if (input.method === "GET" && input.body !== undefined)
    return { ok: false, reason: "not_allowed" };
  const allowed = ALLOWED_CALLS.find(
    (call) => call.method === input.method && call.path.test(input.path),
  );
  if (!allowed) {
    const needsApproval =
      (input.method === "POST" && route("/comments").test(input.path)) ||
      (input.method === "DELETE" && route(`/blocks/${ID}`).test(input.path));
    return { ok: false, reason: needsApproval ? "approval_required" : "not_allowed" };
  }
  // A false value restores or keeps content; anything else could trash or erase it.
  if (
    allowed.guardedBody?.some((key) => input.body?.[key] !== undefined && input.body[key] !== false)
  ) {
    return { ok: false, reason: "approval_required" };
  }
  return { ok: true, kind: allowed.kind };
}

// Notion caps one text object at 2000 characters.
const commentText = z.string().min(1).max(2000);
// What the guardian approves as the page title or block text: compared with
// Notion's current content before anything changes. The 2000-character cap is
// per text object, and a block joins up to 100 of them.
const shownText = z.string().max(200_000);

export const notionWriteSchema = z.discriminatedUnion("operation", [
  z
    .object({
      operation: z.literal("trash"),
      connectionId: z.string().min(1),
      /** A block or a page (pages are blocks too). */
      blockId: notionId,
      /** The page title or the block's text, as the guardian sees it. */
      text: shownText,
    })
    .strict(),
  z
    .object({
      operation: z.literal("comment"),
      connectionId: z.string().min(1),
      pageId: notionId,
      pageTitle: shownText,
      comment: commentText,
    })
    .strict(),
  z
    .object({
      operation: z.literal("reply"),
      connectionId: z.string().min(1),
      discussionId: notionId,
      comment: commentText,
    })
    .strict(),
]);
export type NotionWriteInput = z.infer<typeof notionWriteSchema>;

/** The approved target could not be confirmed, so nothing was sent to change it. */
export class NotionPrecheckFailed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotionPrecheckFailed";
  }
}

export interface NotionResponse {
  status: number;
  data: unknown;
  headers: Record<string, string>;
}

/** The words of a Notion rich-text array, such as a database's title. */
export function plainText(richText: unknown): string {
  return Array.isArray(richText)
    ? richText
        .map((part) =>
          typeof (part as { plain_text?: unknown })?.plain_text === "string"
            ? (part as { plain_text: string }).plain_text
            : "",
        )
        .join("")
    : "";
}

/** The text a guardian recognizes a block by: a child page's or database's
 *  title, or a text block's words. Other blocks (images, dividers) have none. */
export function notionBlockText(block: unknown): string {
  const value = block as Record<string, unknown> | null;
  const type = typeof value?.type === "string" ? value.type : "";
  const content = value?.[type] as { title?: unknown; rich_text?: unknown } | undefined;
  if (type === "child_page" || type === "child_database") {
    return typeof content?.title === "string" ? content.title : "";
  }
  return plainText(content?.rich_text);
}

/** A page's title: the text of its one `title` property. */
export function notionPageTitle(page: unknown): string {
  const properties = (page as { properties?: Record<string, unknown> } | null)?.properties;
  for (const property of Object.values(properties ?? {})) {
    const typed = property as { type?: unknown; title?: unknown };
    if (typed?.type === "title") return plainText(typed.title);
  }
  return "";
}

const sameText = (a: string, b: string) =>
  a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();

function richText(content: string) {
  return [{ type: "text", text: { content } }];
}

/** A Core-only Actor: no appAccess, no token file, and no general-purpose authenticated proxy. */
export function createNotionActor(credential: Credential): Actor {
  const lifetime = new AbortController();
  const material = async (): Promise<SecretRecord> => credential.material;
  const request = async (call: {
    method: "GET" | "POST" | "PATCH" | "DELETE";
    path: string;
    query?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
    version?: string;
  }): Promise<NotionResponse> => {
    const url = new URL(`${NOTION_ORIGIN}${call.path}`);
    for (const [key, value] of Object.entries(call.query ?? {})) {
      if (value === undefined) continue;
      url.searchParams.set(key, String(value));
    }
    lifetime.signal.throwIfAborted();
    const token = (await material()).accessToken;
    lifetime.signal.throwIfAborted();
    if (!token) throw new Error("Notion access token is unavailable.");
    const changes = call.method !== "GET";
    const response = await fetch(url, {
      method: call.method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "Notion-Version": call.version ?? NOTION_DEFAULT_VERSION,
      },
      ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
      redirect: "manual",
      // A change already sent finishes across a credential renewal.
      signal: changes
        ? AbortSignal.timeout(30_000)
        : AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)]),
    });
    if (response.status === 401)
      throw new CredentialRejected({ cause: new Error("Notion refused the access token.") });
    const text = await response.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: response.status, data, headers: { "content-type": "application/json" } };
  };

  // Checks the guardian approved what is there now, so an approval can't trash
  // or comment on something other than what its card showed.
  const confirmShown = async (read: NotionResponse, shown: string, actual: string) => {
    if (read.status !== 200) {
      throw new NotionPrecheckFailed(
        `Notion could not read the approved target (HTTP ${read.status}).`,
      );
    }
    if (!sameText(actual, shown)) {
      throw new NotionPrecheckFailed(
        "The approved Notion target's content has changed since the approval. Request a new approval.",
      );
    }
  };

  return {
    operations: () => [
      {
        name: "call",
        description: "Read Notion, or make an ordinary edit, through the allowlisted API calls.",
        inputSchema: z.toJSONSchema(notionCallSchema),
      },
      {
        name: "write",
        description:
          "Trash a block or page, or post a comment, approved through core:notion_write.",
        inputSchema: z.toJSONSchema(notionWriteSchema),
      },
    ],
    stop: Effect.sync(() => lifetime.abort()),
    invoke: ({ operation, input }) =>
      promised(async () => {
        if (operation === "call") {
          const parsed = notionCallSchema.parse(input);
          const check = checkNotionCall(parsed);
          if (!check.ok || parsed.method === "DELETE") {
            throw new Error("This Notion call is not allowed.");
          }
          return request({
            method: parsed.method,
            path: parsed.path,
            query: parsed.query,
            body: parsed.body,
            version: parsed.headers?.["Notion-Version"],
          });
        }
        if (operation === "write") {
          const parsed = notionWriteSchema.parse(input);
          if (parsed.operation === "trash") {
            const block = await request({ method: "GET", path: `/v1/blocks/${parsed.blockId}` });
            await confirmShown(block, parsed.text, notionBlockText(block.data));
            // Deleting a block, a page included, moves it to Notion's trash.
            return request({ method: "DELETE", path: `/v1/blocks/${parsed.blockId}` });
          }
          if (parsed.operation === "comment") {
            const page = await request({ method: "GET", path: `/v1/pages/${parsed.pageId}` });
            await confirmShown(page, parsed.pageTitle, notionPageTitle(page.data));
            return request({
              method: "POST",
              path: "/v1/comments",
              body: { parent: { page_id: parsed.pageId }, rich_text: richText(parsed.comment) },
            });
          }
          return request({
            method: "POST",
            path: "/v1/comments",
            body: { discussion_id: parsed.discussionId, rich_text: richText(parsed.comment) },
          });
        }
        throw new Error("Unsupported Notion operation.");
      }),
  };
}

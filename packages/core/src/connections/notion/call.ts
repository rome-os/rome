// The tool that reads Notion and makes ordinary edits.

import { Effect } from "effect";
import { z } from "zod";
import { defineTool, toolError } from "../built-in-tool.js";
import {
  checked,
  ID,
  type NotionColumn,
  notionColumns,
  optionsOf,
  read,
  request,
  resultOf,
  Stopped,
  type Workspace,
} from "./api.js";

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
  /** The only body keys the call may carry, when it could do more than Rome allows. */
  onlyBody?: readonly string[];
}

const route = (pattern: string) => new RegExp(`^/v1${pattern}$`);

const TRASH_KEYS = ["archived", "in_trash", "is_archived"];
// No `parent`, which moves the database.
const DATABASE_KEYS = ["title", "description", "icon", "cover", "is_inline", "properties"];

const DATABASE_PATH = route(`/(?:databases|data_sources)/${ID}`);

// Everything else (deleting blocks, comments, moving pages, views, file
// uploads, other hosts) is refused. Trash, comments and database changes that
// can lose content go through the `write` tool, which needs the guardian's
// approval.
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
    guardedBody: [...TRASH_KEYS, "erase_content"],
  },
  { method: "PATCH", path: route(`/blocks/${ID}/children`), kind: "edit" },
  {
    method: "PATCH",
    path: route(`/blocks/${ID}`),
    kind: "edit",
    guardedBody: TRASH_KEYS,
  },
  { method: "POST", path: route("/databases"), kind: "edit" },
  // The tool also compares `properties` with the current columns before it sends either.
  {
    method: "PATCH",
    path: route(`/databases/${ID}`),
    kind: "edit",
    guardedBody: TRASH_KEYS,
    onlyBody: [...DATABASE_KEYS, ...TRASH_KEYS],
  },
  {
    method: "PATCH",
    path: route(`/data_sources/${ID}`),
    kind: "edit",
    onlyBody: DATABASE_KEYS,
  },
];

const queryKeys = ["start_cursor", "page_size", "block_id", "filter_properties"] as const;
const queryValue = z.union([z.string(), z.number(), z.boolean()]);

const notionCallSchema = z
  .object({
    path: z.string(),
    // DELETE parses so a delete can be pointed at the `write` tool.
    method: z.enum(["GET", "POST", "PATCH", "DELETE"]).default("GET"),
    query: z.partialRecord(z.enum(queryKeys), queryValue).optional(),
    body: z.record(z.string(), z.unknown()).optional(),
    // Only the API version may be chosen; no other header reaches Notion.
    headers: z
      .object({ "Notion-Version": z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })
      .strict()
      .optional(),
  })
  .strict();
type NotionCallInput = z.infer<typeof notionCallSchema>;

/** Why a well-formed call is refused, or the kind of call it is. */
type NotionCallCheck =
  | { ok: true; kind: NotionCallKind }
  | { ok: false; reason: "approval_required" | "not_allowed" };

/** Match a call against the allowlist. A trash or erase in the body of an
 *  otherwise ordinary edit needs approval, as does every comment and delete. */
function checkNotionCall(input: NotionCallInput): NotionCallCheck {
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
  const { onlyBody } = allowed;
  if (onlyBody && Object.keys(input.body ?? {}).some((key) => !onlyBody.includes(key)))
    return { ok: false, reason: "not_allowed" };
  // A false value restores or keeps content; anything else could trash or erase it.
  if (
    allowed.guardedBody?.some((key) => input.body?.[key] !== undefined && input.body[key] !== false)
  ) {
    return { ok: false, reason: "approval_required" };
  }
  return { ok: true, kind: allowed.kind };
}

// Notion matches option names without regard to case or surrounding spaces.
const looseName = (name: unknown) =>
  String(name ?? "")
    .trim()
    .toLowerCase();

const decodedId = (id: string) => {
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
};

/** Why a `properties` change could lose what pages hold, or null when it only
 *  adds, renames, or changes settings that keep every value. What this does not
 *  recognize counts as a loss. */
function notionColumnLoss(columns: readonly NotionColumn[], properties: unknown) {
  for (const [key, value] of Object.entries((properties ?? {}) as Record<string, unknown>)) {
    const current =
      columns.find((column) => column.name === key) ??
      columns.find((column) => decodedId(column.id) === decodedId(key)) ??
      columns.find((column) => looseName(column.name) === looseName(key));
    if (value === null) return `it removes the column "${current?.name ?? key}"`;
    if (!current) continue;
    const settings = value as Record<string, unknown>;
    const types = Object.keys(settings).filter(
      (name) => !["id", "name", "description", "type"].includes(name),
    );
    if (settings.type !== undefined) types.push(String(settings.type));
    if (types.some((type) => type !== current.type))
      return `it changes the type of the column "${current.name}"`;
    if (types.length > 0 && current.type === "relation")
      return `it changes what the relation column "${current.name}" points at`;
    const kept = optionsOf(settings[current.type]);
    const dropped = kept
      ? current.options.filter(
          (option) =>
            !kept.some(
              (keep) =>
                // Everything the entry names must be this option, so one entry keeps one.
                (keep?.id !== undefined || keep?.name !== undefined) &&
                (keep.id === undefined || keep.id === option.id) &&
                (keep.name === undefined || looseName(keep.name) === looseName(option.name)),
            ),
        )
      : [];
    if (dropped.length > 0)
      return `it leaves out options of the column "${current.name}" (${dropped.map((option) => option.name).join(", ")}), which removes them`;
  }
  return null;
}

const ALLOWED_SUMMARY =
  "Reads: POST /v1/search; GET /v1/users, /v1/users/me, /v1/users/{id}; GET /v1/pages/{id} and /v1/pages/{id}/properties/{property}; GET /v1/blocks/{id} and /v1/blocks/{id}/children; GET /v1/databases/{id} or /v1/data_sources/{id} and POST their /query; GET /v1/comments and /v1/comments/{id}. Edits: POST /v1/pages (create), PATCH /v1/pages/{id} (properties, icon, cover), PATCH /v1/blocks/{id}/children (append), PATCH /v1/blocks/{id} (change a block), POST /v1/databases (create a database), PATCH /v1/databases/{id} or /v1/data_sources/{id} (title, description, icon, cover, is_inline, properties: add or rename columns, change settings). Query: start_cursor, page_size, block_id, filter_properties. The only header is Notion-Version (default 2022-06-28).";

const WRITE_TOOL = "notion:write with the same account";

/** Refuses a change of columns that can lose what pages hold. */
function keepsValues(database: unknown, properties: unknown): void {
  const columns = notionColumns(database);
  if (!columns)
    throw new Stopped({
      message:
        "In this Notion-Version a database's columns belong to its data sources: change them with PATCH /v1/data_sources/{id}.",
    });
  const loss = notionColumnLoss(columns, properties);
  if (loss)
    throw new Stopped({
      message: `notion_approval_required: This change can lose values: ${loss}. Read the database for its title and column types, then use ${WRITE_TOOL} (operation change_columns).`,
    });
}

export const call = defineTool({
  name: "call",
  description: `Call the Notion API as this account: read pages, databases, blocks, comments and users, and make ordinary edits to pages and databases the guardian shared. ${ALLOWED_SUMMARY} Moving a page or block to the trash (DELETE, or archived/in_trash in a PATCH), erasing page content, posting comments, and database changes that can lose values (removing a column or its options, changing a column's type or relation) are refused here with notion_approval_required: use this account's \`write\` tool, which needs the guardian's approval. Other Notion endpoints are refused. Rome receives no Notion events, so no routine or defer can wait for one: read on a schedule instead. An error with connection_required says how to reconnect Notion: follow it.`,
  annotations: { readOnlyHint: false },
  input: notionCallSchema,
  run: Effect.fnUntraced(function* (workspace: Workspace, input) {
    const check = checkNotionCall(input);
    if (!check.ok)
      return toolError(
        check.reason === "approval_required"
          ? `notion_approval_required: Trashing, erasing and comments need the guardian's approval. Read the page or block for its title or text, then use ${WRITE_TOOL}.`
          : `This Notion call is not allowed. ${ALLOWED_SUMMARY}`,
      );
    const { method, path, query, body } = input;
    const version = input.headers?.["Notion-Version"];
    const sent = { method, path, query, body, version };
    if (check.kind === "read") return yield* resultOf(read(workspace, sent));
    return yield* resultOf(
      Effect.gen(function* () {
        if (method === "PATCH" && DATABASE_PATH.test(path) && body?.properties) {
          const database = yield* read(workspace, { method: "GET", path, version });
          // Notion's own refusal, before anything changed.
          if (database.status !== 200) return database;
          yield* checked(() => keepsValues(database.data, body.properties));
        }
        return yield* request(workspace, sent);
      }),
    );
  }),
});

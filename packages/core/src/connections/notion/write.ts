// The tool for changes that need the guardian's approval.

import { Effect } from "effect";
import { z } from "zod";
import { defineTool } from "../built-in-tool.js";
import {
  checked,
  NOTION_DEFAULT_VERSION,
  notionBlockText,
  type NotionColumn,
  notionColumns,
  notionId,
  notionPageTitle,
  type NotionResponse,
  plainText,
  read,
  request,
  resultOf,
  Stopped,
  type Workspace,
} from "./api.js";

/** The first version with data sources, for approved writes to one. */
const DATA_SOURCE_VERSION = "2025-09-03";

// Notion caps one text object at 2000 characters.
const commentText = z.string().min(1).max(2000);
// What the guardian approves as the page title or block text: compared with
// Notion's current content before anything changes. The 2000-character cap is
// per text object, and a block joins up to 100 of them.
const shownText = z.string().max(200_000);

/** The column types whose values are picked from a list of options. */
const OPTION_TYPES = ["select", "multi_select", "status"];

// One column as the guardian sees it, and the one change to it that can lose
// its values. `column` and `type` are compared with Notion before the change.
const column = { column: z.string().min(1), type: z.string().min(1) };
const columnChangeSchema = z.discriminatedUnion("change", [
  z.object({ ...column, change: z.literal("remove") }).strict(),
  z
    .object({
      ...column,
      change: z.literal("convert"),
      /** The new type with its settings, such as `{ "number": { "format": "number" } }`. */
      to: z
        .record(z.string(), z.unknown())
        .refine((to) => Object.keys(to).length === 1, "Name one new type."),
    })
    .strict(),
  z
    .object({
      ...column,
      change: z.literal("remove_options"),
      options: z.array(z.string().min(1)).min(1),
    })
    .strict(),
]);
type NotionColumnChange = z.infer<typeof columnChangeSchema>;

const notionWriteSchema = z.discriminatedUnion("operation", [
  z
    .object({
      operation: z.literal("trash"),
      /** A block or a page (pages are blocks too). */
      blockId: notionId,
      /** The page title or the block's text, as the guardian sees it. */
      text: shownText,
    })
    .strict(),
  z
    .object({
      operation: z.literal("comment"),
      pageId: notionId,
      pageTitle: shownText,
      comment: commentText,
    })
    .strict(),
  z
    .object({
      operation: z.literal("reply"),
      discussionId: notionId,
      comment: commentText,
    })
    .strict(),
  z
    .object({
      operation: z.literal("change_columns"),
      target: z.enum(["database", "data_source"]),
      targetId: notionId,
      /** The database's title, as the guardian sees it. */
      title: shownText,
      changes: z
        .array(columnChangeSchema)
        .min(1)
        .max(50)
        .refine(
          (changes) => new Set(changes.map((change) => change.column)).size === changes.length,
          "Change each column once.",
        ),
    })
    .strict(),
]);
type NotionWriteInput = z.infer<typeof notionWriteSchema>;

/** The `properties` body for approved changes, once each column still is what
 *  the approval showed. */
function approvedColumns(columns: readonly NotionColumn[], changes: readonly NotionColumnChange[]) {
  const properties: Record<string, unknown> = {};
  for (const change of changes) {
    const current = columns.find((column) => column.name === change.column);
    if (!current || current.type !== change.type) {
      throw new Stopped({
        message: `The database has no "${change.type}" column named "${change.column}". Read it again.`,
      });
    }
    if (change.change === "remove") {
      properties[current.name] = null;
      continue;
    }
    if (change.change === "convert") {
      // Same type, new list: the card would not say which options go.
      if (OPTION_TYPES.includes(current.type) && current.type in change.to) {
        throw new Stopped({
          message: `The column "${current.name}" already is a "${current.type}" column. Use remove_options to remove its options.`,
        });
      }
      properties[current.name] = change.to;
      continue;
    }
    const missing = change.options.find(
      (name) => !current.options.some((option) => option.name === name),
    );
    if (missing !== undefined) {
      throw new Stopped({
        message: `The column "${current.name}" has no option named "${missing}". Read the database again.`,
      });
    }
    properties[current.name] = {
      [current.type]: {
        options: current.options
          .filter((option) => !change.options.includes(option.name ?? ""))
          .map(({ id }) => ({ id })),
      },
    };
  }
  return properties;
}

const sameText = (a: string, b: string) =>
  a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();

function richText(content: string) {
  return [{ type: "text", text: { content } }];
}

/** Checks that the guardian approved what is there now, so an approval can't
 *  trash or comment on something other than what its card showed. */
function confirmShown({ status, data }: NotionResponse, shown: string, textOf: TextOf): void {
  if (status !== 200)
    throw new Stopped({
      message: `Notion could not read the approved target (HTTP ${status}). Check its id, and that it is shared with Rome.`,
    });
  if (!sameText(textOf(data), shown))
    throw new Stopped({
      message:
        "The approved Notion target's content has changed since the approval. Read it again.",
    });
}
type TextOf = (data: unknown) => string;

function columnChange(change: NotionColumnChange): string {
  if (change.change === "remove")
    return `Remove this ${change.type} column and its value on every page.`;
  if (change.change === "remove_options")
    return `Remove these options from this ${change.type} column, on every page: ${change.options.join(", ")}`;
  return `Change this ${change.type} column to ${JSON.stringify(change.to)}. Values that do not fit are lost.`;
}

function cardOf(input: NotionWriteInput) {
  if (input.operation === "trash") {
    return {
      title: "Move to Notion trash",
      summary:
        "Move this page or block, and everything inside it, to the trash in your connected Notion workspace. It can be restored from Notion's trash.",
      fields: [
        { label: "Title or text", value: input.text || "(no text)" },
        { label: "Page or block ID", value: input.blockId },
      ],
    };
  }
  if (input.operation === "comment") {
    return {
      title: "Post a Notion comment",
      summary: "Post this comment on the page. Everyone who can see the page can read it.",
      fields: [
        { label: "Page", value: input.pageTitle || "(untitled)" },
        { label: "Page ID", value: input.pageId },
        { label: "Comment", value: input.comment },
      ],
    };
  }
  if (input.operation === "change_columns") {
    // A database can hold several data sources, each with its own title and columns.
    const target = input.target === "database" ? "Database" : "Data source";
    return {
      title: "Change Notion database columns",
      summary: `Change these columns for every page in the ${target.toLowerCase()}. Values in them can be lost.`,
      fields: [
        { label: target, value: input.title || "(untitled)" },
        { label: `${target} ID`, value: input.targetId },
        ...input.changes.map((change) => ({
          label: `Column "${change.column}"`,
          value: columnChange(change),
        })),
      ],
    };
  }
  return {
    title: "Reply to a Notion discussion",
    summary: "Post this reply in the discussion. Everyone who can see the page can read it.",
    fields: [
      { label: "Discussion ID", value: input.discussionId },
      { label: "Reply", value: input.comment },
    ],
  };
}

const change = Effect.fnUntraced(function* (workspace: Workspace, input: NotionWriteInput) {
  if (input.operation === "trash") {
    const path = `/v1/blocks/${input.blockId}`;
    const block = yield* read(workspace, { method: "GET", path });
    yield* checked(() => confirmShown(block, input.text, notionBlockText));
    // Deleting a block, a page included, moves it to Notion's trash.
    return yield* request(workspace, { method: "DELETE", path });
  }
  if (input.operation === "change_columns") {
    const target =
      input.target === "database"
        ? { path: `/v1/databases/${input.targetId}`, version: NOTION_DEFAULT_VERSION }
        : { path: `/v1/data_sources/${input.targetId}`, version: DATA_SOURCE_VERSION };
    const database = yield* read(workspace, { method: "GET", ...target });
    const properties = yield* checked(() => {
      confirmShown(database, input.title, (data) =>
        plainText((data as { title?: unknown } | null)?.title),
      );
      return approvedColumns(notionColumns(database.data) ?? [], input.changes);
    });
    return yield* request(workspace, { method: "PATCH", ...target, body: { properties } });
  }
  if (input.operation === "comment") {
    const page = yield* read(workspace, { method: "GET", path: `/v1/pages/${input.pageId}` });
    yield* checked(() => confirmShown(page, input.pageTitle, notionPageTitle));
  }
  const place =
    input.operation === "comment"
      ? { parent: { page_id: input.pageId } }
      : { discussion_id: input.discussionId };
  return yield* request(workspace, {
    method: "POST",
    path: "/v1/comments",
    body: { ...place, rich_text: richText(input.comment) },
  });
});

export const write = defineTool({
  name: "write",
  description:
    "Make a change as this Notion account that needs the guardian's approval: move a page or block to the trash (operation trash, with blockId and text: the page's current title or the block's current text), comment on a page (operation comment, with pageId, pageTitle: its current title, and comment), reply in a discussion (operation reply, with discussionId and comment), or change database columns in a way that can lose values (operation change_columns, with target database or data_source, targetId, title: its current title, and changes: each has column, type: its current type, and change: remove, convert with to: the new type and its settings such as {\"number\":{}}, or remove_options with options: the option names). Get ids, titles and text from this account's `call` tool first. The guardian approves each exact change on an approval card, including scheduled and nested calls, and one approval covers one change. Before it changes anything, Rome checks that the title, block text or columns still match what was approved; a reply has no such check. Comments are plain text, up to 2000 characters.",
  annotations: { readOnlyHint: false },
  input: notionWriteSchema,
  rome: {
    approval: {
      untouched: "Nothing was changed.",
      card(args) {
        // The JSON schema a call is checked against can't say every rule.
        const parsed = notionWriteSchema.safeParse(args);
        return parsed.success
          ? cardOf(parsed.data)
          : { title: "Change Notion", summary: "Invalid request; nothing will change." };
      },
    },
  },
  run: (workspace: Workspace, input) =>
    resultOf(
      change(workspace, input),
      "Nothing was changed. The approval is used up, so another try needs a new one.",
    ),
});

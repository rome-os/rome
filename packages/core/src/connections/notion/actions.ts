import { z } from "zod";
import type { ActionResult } from "../../apps/actions/types.js";
import { CredentialRejected } from "../errors.js";
import { type ConnectionTool, parseWith, type ToolService, toolAction } from "../tool.js";
import {
  checkNotionCall,
  NotionPrecheckFailed,
  type NotionCallInput,
  notionCallSchema,
  notionWriteSchema,
  type NotionResponse,
  type NotionWriteInput,
} from "./api.js";

const ALLOWED_SUMMARY =
  "Reads: POST /v1/search; GET /v1/users, /v1/users/me, /v1/users/{id}; GET /v1/pages/{id} and /v1/pages/{id}/properties/{property}; GET /v1/blocks/{id} and /v1/blocks/{id}/children; GET /v1/databases/{id} or /v1/data_sources/{id} and POST their /query; GET /v1/comments and /v1/comments/{id}. Edits: POST /v1/pages (create), PATCH /v1/pages/{id} (properties, icon, cover), PATCH /v1/blocks/{id}/children (append), PATCH /v1/blocks/{id} (change a block). Query: start_cursor, page_size, block_id, filter_properties. The only header is Notion-Version (default 2022-06-28).";

function notionError(data: unknown): string {
  const message = (data as { message?: unknown } | null)?.message;
  return typeof message === "string" && message ? `: ${message}` : ".";
}

const NOTION: ToolService = {
  kind: "notion",
  label: "Notion",
  code: "notion",
  // No connection_required: Notion may still be connected through Composio,
  // and connector_proxy goes there on this code.
  notConnected: "notion_not_connected: No Rome-managed Notion connection.",
  ambiguous:
    "notion_connection_ambiguous: More than one Notion workspace is connected. Keep one in Settings → Connections.",
};

function reply(result: unknown): ActionResult {
  const { status, data } = result as NotionResponse;
  if (status < 200 || status >= 300)
    return { status: "error", error: `Notion returned HTTP ${status}${notionError(data)}` };
  return { status: "ok", data: result };
}

function card(input: NotionWriteInput) {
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
  return {
    title: "Reply to a Notion discussion",
    summary: "Post this reply in the discussion. Everyone who can see the page can read it.",
    fields: [
      { label: "Discussion ID", value: input.discussionId },
      { label: "Reply", value: input.comment },
    ],
  };
}

const callTool: ConnectionTool<NotionCallInput> = {
  service: NOTION,
  name: "notion_call",
  description: `Call the Notion API through the Rome-managed Notion connection: read pages, databases, blocks, comments and users, and make ordinary edits to pages the guardian shared. ${ALLOWED_SUMMARY} Moving a page or block to the trash (DELETE, or archived/in_trash in a PATCH), erasing page content, and posting comments are refused here with notion_approval_required: use core:notion_write, which needs the guardian's approval. Other Notion endpoints are refused. Replies include connectionId for core:notion_write. notion_not_connected means no Rome-managed Notion connection: Notion is then the Composio Notion connection. notion_connection_broken carries connection_required: the guardian must reconnect Notion in Settings → Connections; never switch to Composio for it.`,
  annotations: { readOnlyHint: false },
  operation: "call",
  // Takes the proxy's call as it comes: connector_proxy forwards it whole.
  inputSchema: z.toJSONSchema(
    z
      .object({
        path: z.string(),
        method: z.string().optional(),
        host: z.string().optional(),
        query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
        body: z.unknown().optional(),
        headers: z.record(z.string(), z.string()).optional(),
      })
      .strict(),
  ),
  parse(args) {
    const parsed = notionCallSchema.safeParse({ method: "GET", ...(args as object) });
    const check = parsed.success ? checkNotionCall(parsed.data) : null;
    if (parsed.success && check?.ok) return { ok: true, input: parsed.data };
    return {
      ok: false,
      error:
        check?.ok === false && check.reason === "approval_required"
          ? "notion_approval_required: Trashing, erasing and comments need the guardian's approval. Use core:notion_write with this call's connectionId."
          : `This Notion call is not allowed. ${ALLOWED_SUMMARY}`,
    };
  },
  reply,
  failed(error, input) {
    if (error instanceof CredentialRejected)
      return "Notion refused the connection's token. Rome is renewing it: retry once, and if it fails again ask the guardian to reconnect Notion.";
    const check = checkNotionCall(input);
    return check.ok && check.kind === "read"
      ? "Notion read failed. Check the Notion connection and retry."
      : "Notion edit failed or its outcome is unknown. Read the page before retrying.";
  },
};

const write: ConnectionTool<NotionWriteInput> = {
  service: NOTION,
  name: "notion_write",
  description:
    "Make a Notion change that needs the guardian's approval, through the Rome-managed Notion connection: move a page or block to the trash (operation trash, with blockId and its current title or text), comment on a page (operation comment, with pageId, its current title and the comment), or reply in a discussion (operation reply, with discussionId and the comment). Get connectionId, titles and text from core:notion_call or connector:connector_proxy first. The guardian approves each exact change on an approval card, including scheduled and nested calls, and one approval covers one change. Before trashing or commenting, Rome checks that the page title or block text still matches what was approved. Comments are plain text, up to 2000 characters. notion_connection_changed means the connectionId is stale: read again and use the new one.",
  annotations: { readOnlyHint: false },
  operation: "write",
  inputSchema: z.toJSONSchema(notionWriteSchema),
  parse: parseWith(notionWriteSchema, "Invalid Notion change."),
  approval: {
    connectionChanged:
      "notion_connection_changed: No Rome-managed Notion connection has this connectionId. Read Notion again and use its connectionId.",
    subject: "Notion change",
    untouched: "Nothing was changed.",
    card,
    invalidCard: { title: "Change Notion", summary: "Invalid request; nothing will change." },
  },
  reply,
  failed(error) {
    // Checked before any change was sent: Notion holds what it held.
    if (error instanceof NotionPrecheckFailed) return `${error.message} Nothing was changed.`;
    const reason =
      error instanceof Error && !(error instanceof CredentialRejected) ? ` ${error.message}` : "";
    // A timeout after Notion accepted a comment can't safely be retried automatically.
    return `Notion change failed or its outcome is unknown.${reason} Check Notion before requesting a new approval; do not automatically retry.`;
  },
};

export const NOTION_TOOLS: readonly ConnectionTool[] = [callTool, write];

export const NOTION_CALL_ACTION = toolAction(callTool.name);
export const NOTION_WRITE_ACTION = toolAction(write.name);

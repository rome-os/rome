import { hashArgs } from "../../apps/actions/replay.js";
import { z } from "zod";
import type { ActionRegistry, ActionResult } from "../../apps/actions/types.js";
import { approvedSendId, type ApprovedSendOptions } from "../approved-send.js";
import { CredentialRejected } from "../errors.js";
import type { ConnectionRegistry } from "../registry.js";
import {
  checkNotionCall,
  NotionPrecheckFailed,
  notionCallSchema,
  notionWriteSchema,
  type NotionResponse,
  type NotionWriteInput,
} from "./api.js";
import { connectionRequiredError } from "../connection-required.js";

export const NOTION_CALL_ACTION = "core:notion_call";
export const NOTION_WRITE_ACTION = "core:notion_write";

const ALLOWED_SUMMARY =
  "Reads: POST /v1/search; GET /v1/users, /v1/users/me, /v1/users/{id}; GET /v1/pages/{id} and /v1/pages/{id}/properties/{property}; GET /v1/blocks/{id} and /v1/blocks/{id}/children; GET /v1/databases/{id} or /v1/data_sources/{id} and POST their /query; GET /v1/comments and /v1/comments/{id}. Edits: POST /v1/pages (create), PATCH /v1/pages/{id} (properties, icon, cover), PATCH /v1/blocks/{id}/children (append), PATCH /v1/blocks/{id} (change a block). Query: start_cursor, page_size, block_id, filter_properties. The only header is Notion-Version (default 2022-06-28).";

function notionError(data: unknown): string {
  const message = (data as { message?: unknown } | null)?.message;
  return typeof message === "string" && message ? `: ${message}` : ".";
}

function response(result: unknown, connectionId: string): ActionResult {
  const reply = result as NotionResponse;
  if (reply.status < 200 || reply.status >= 300) {
    return {
      status: "error",
      error: `Notion returned HTTP ${reply.status}${notionError(reply.data)}`,
    };
  }
  return { status: "ok", data: { ...reply, connectionId } };
}

function preview(input: NotionWriteInput) {
  if (input.operation === "trash") {
    return {
      kind: "generic" as const,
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
      kind: "generic" as const,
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
    kind: "generic" as const,
    title: "Reply to a Notion discussion",
    summary: "Post this reply in the discussion. Everyone who can see the page can read it.",
    fields: [
      { label: "Discussion ID", value: input.discussionId },
      { label: "Reply", value: input.comment },
    ],
  };
}

export function registerNotionActions(
  actions: Pick<ActionRegistry, "register">,
  connections: Pick<ConnectionRegistry, "find"> | undefined,
  options: ApprovedSendOptions = {},
): void {
  actions.register({
    config: {
      name: NOTION_CALL_ACTION,
      type: "system",
      description: `Call the Notion API through the Rome-managed Notion connection: read pages, databases, blocks, comments and users, and make ordinary edits to pages the guardian shared. ${ALLOWED_SUMMARY} Moving a page or block to the trash (DELETE, or archived/in_trash in a PATCH), erasing page content, and posting comments are refused here with notion_approval_required: use core:notion_write, which needs the guardian's approval. Other Notion endpoints are refused. Replies include connectionId for core:notion_write. notion_not_connected means no Rome-managed Notion connection: Notion is then the Composio Notion connection. notion_connection_broken carries connection_required: the guardian must reconnect Notion in Settings → Connections; never switch to Composio for it.`,
      complexity: "simple",
      speed: "moderate",
      reliability: "high",
      sideEffects: "write",
    },
    // Accept proxy-shaped candidates so an absent Notion connection can fall
    // back to Composio. The strict allowlist runs after that check.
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
    async execute(args) {
      if (options.forward) return options.forward(NOTION_CALL_ACTION, args);
      if (!connections) return { status: "error", error: "Notion service unavailable." };
      const found = connections.find("notion").filter((connection) => connection.state() !== null);
      if (found.length === 0)
        return {
          status: "error",
          error: "notion_not_connected: No Rome-managed Notion connection.",
        };
      if (found.length !== 1)
        return {
          status: "error",
          error:
            "notion_connection_ambiguous: More than one Notion workspace is connected. Keep one in Settings → Connections.",
        };
      if (!found[0].act)
        return {
          status: "error",
          error: connectionRequiredError("notion_connection_broken", {
            kind: "notion",
            service: "Notion",
            state: "broken",
            connect: "settings",
          }),
        };
      const parsed = notionCallSchema.safeParse({ method: "GET", ...args });
      const check = parsed.success ? checkNotionCall(parsed.data) : null;
      if (!parsed.success || !check?.ok) {
        return {
          status: "error",
          error:
            check?.ok === false && check.reason === "approval_required"
              ? "notion_approval_required: Trashing, erasing and comments need the guardian's approval. Use core:notion_write with this call's connectionId."
              : `This Notion call is not allowed. ${ALLOWED_SUMMARY}`,
        };
      }
      try {
        return response(
          await found[0].act.invoke({ operation: "call", input: parsed.data }),
          found[0].id,
        );
      } catch (error) {
        if (error instanceof CredentialRejected) {
          return {
            status: "error",
            error:
              "Notion refused the connection's token. Rome is renewing it: retry once, and if it fails again ask the guardian to reconnect Notion.",
          };
        }
        return {
          status: "error",
          error:
            check.kind === "read"
              ? "Notion read failed. Check the Notion connection and retry."
              : "Notion edit failed or its outcome is unknown. Read the page before retrying.",
        };
      }
    },
  });
  actions.register({
    config: {
      name: NOTION_WRITE_ACTION,
      type: "system",
      description:
        "Make a Notion change that needs the guardian's approval, through the Rome-managed Notion connection: move a page or block to the trash (operation trash, with blockId and its current title or text), comment on a page (operation comment, with pageId, its current title and the comment), or reply in a discussion (operation reply, with discussionId and the comment). Get connectionId, titles and text from core:notion_call or connector:connector_proxy first. The guardian approves each exact change on an approval card, including scheduled and nested calls, and one approval covers one change. Before trashing or commenting, Rome checks that the page title or block text still matches what was approved. Comments are plain text, up to 2000 characters. notion_connection_changed means the connectionId is stale: read again and use the new one.",
      complexity: "simple",
      speed: "moderate",
      reliability: "high",
      sideEffects: "write",
      requiresApproval: true,
    },
    inputSchema: z.toJSONSchema(notionWriteSchema),
    preview(args) {
      const parsed = notionWriteSchema.safeParse(args);
      if (!parsed.success)
        return {
          kind: "generic",
          title: "Change Notion",
          summary: "Invalid request; nothing will change.",
        };
      return preview(parsed.data);
    },
    async execute(args) {
      if (options.forward) return options.forward(NOTION_WRITE_ACTION, args, approvedSendId());
      if (!connections) return { status: "error", error: "Notion service unavailable." };
      const parsed = notionWriteSchema.safeParse(args);
      if (!parsed.success)
        return { status: "error", error: "Invalid Notion change. Nothing was changed." };
      const connection = connections
        .find("notion")
        .find((entry) => entry.id === parsed.data.connectionId);
      if (!connection)
        return {
          status: "error",
          error:
            "notion_connection_changed: No Rome-managed Notion connection has this connectionId. Read Notion again and use its connectionId. Nothing was changed.",
        };
      if (!connection.act)
        return {
          status: "error",
          error: connectionRequiredError(
            "notion_connection_broken",
            { kind: "notion", service: "Notion", state: "broken", connect: "settings" },
            "Nothing was changed.",
          ),
        };
      const approved = approvedSendId();
      if (
        !approved ||
        !options.claimApprovedSend ||
        !(await options.claimApprovedSend(approved, hashArgs(parsed.data)))
      ) {
        return {
          status: "error",
          error: "This exact Notion change has no unused guardian approval. Nothing was changed.",
        };
      }
      try {
        return response(
          await connection.act.invoke({ operation: "write", input: parsed.data }),
          connection.id,
        );
      } catch (error) {
        // Checked before any change was sent: Notion holds what it held.
        if (error instanceof NotionPrecheckFailed) {
          return { status: "error", error: `${error.message} Nothing was changed.` };
        }
        const reason =
          error instanceof Error && !(error instanceof CredentialRejected)
            ? ` ${error.message}`
            : "";
        // A timeout after Notion accepted a comment can't safely be retried automatically.
        return {
          status: "error",
          error: `Notion change failed or its outcome is unknown.${reason} Check Notion before requesting a new approval; do not automatically retry.`,
        };
      }
    },
  });
}

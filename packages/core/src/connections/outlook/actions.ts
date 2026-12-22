import { z } from "zod";
import type { ActionResult } from "../../apps/actions/types.js";
import { connectionRequiredError } from "../connection-required.js";
import { type ConnectionTool, parseWith, type ToolService, toolAction } from "../tool.js";
import { outlookReadSchema, outlookSendSchema, type OutlookResponse } from "./api.js";

/** Microsoft reports Graph scopes either bare or with the Graph resource prefix. */
export function hasScope(scopes: unknown, scope: string): boolean {
  return (
    Array.isArray(scopes) &&
    scopes.some(
      (granted) =>
        typeof granted === "string" &&
        [scope, `https://graph.microsoft.com/${scope}`].includes(granted),
    )
  );
}

/** Graph's own error code, such as `syncStateNotFound`, when its body names one. */
function graphErrorCode(data: unknown): string | null {
  const code = (data as { error?: { code?: unknown } } | null)?.error?.code;
  return typeof code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : null;
}

const OUTLOOK: ToolService = {
  kind: "microsoft",
  label: "Outlook",
  code: "outlook",
  notConnected: connectionRequiredError("outlook_not_connected", {
    kind: "microsoft",
    service: "Outlook",
    state: "not_connected",
    connect: "connect_service",
  }),
  ambiguous:
    "outlook_connection_broken: Outlook connection is ambiguous. Fix Outlook in Settings → Connections.",
};

function reply(result: unknown): ActionResult {
  const { status, data } = result as OutlookResponse;
  if (status < 200 || status >= 300) {
    const code = graphErrorCode(data);
    return {
      status: "error",
      error: `Microsoft Graph returned HTTP ${status}${code ? ` (${code})` : ""}.`,
    };
  }
  return { status: "ok", data: result };
}

const read: ConnectionTool<z.infer<typeof outlookReadSchema>> = {
  service: OUTLOOK,
  name: "outlook_read",
  description:
    "Read the mailbox of Rome's Outlook connection through Microsoft Graph. GET only: /v1.0/me, /v1.0/me/messages, /v1.0/me/messages/{id}, /v1.0/me/mailFolders, /v1.0/me/mailFolders/{id}, /v1.0/me/mailFolders/{id}/messages, /v1.0/me/mailFolders/{id}/messages/delta. Query options: $select, $filter, $search, $top, $skip, $orderby, $count, and for the delta $deltatoken, $skiptoken and changeType. No modifying, moving, deleting or flagging mail, and no attachments. Returns connectionId for core:outlook_send; /v1.0/me returns the sender address (mail, else userPrincipalName). Calendar, contacts and other Graph APIs are not available. When Outlook is not connected, not with read permission, or broken, the error carries connection_required with what to do.",
  annotations: { readOnlyHint: true },
  operation: "read",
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
  parse: parseWith(
    outlookReadSchema,
    "Only Outlook profile, message and mail folder GETs without custom headers or body are allowed. Send with core:outlook_send; every message requires guardian approval.",
  ),
  permission: {
    granted: (scopes) => hasScope(scopes, "Mail.Read"),
    code: "outlook_not_connected",
  },
  reply,
  failed: () => "Outlook read failed. Check the Outlook connection and retry.",
};

const send: ConnectionTool<z.infer<typeof outlookSendSchema>> = {
  service: OUTLOOK,
  name: "outlook_send",
  description:
    "Send one new plain-text message through Rome's Outlook connection, only after the guardian approves this exact From/To/Subject/Body on the approval card. First read /v1.0/me with core:outlook_read to get connectionId and the From address. To answer a message, send a new message to its sender with a matching subject; it is not threaded as an Outlook reply. No attachments, Cc, Bcc or drafts. Every invocation requires a fresh approval, including scheduled and nested calls. outlook_send_not_granted means the connection lacks send permission, and outlook_connection_broken that it is broken: both carry connection_required, which says to ask the guardian to reconnect Outlook in Settings → Connections. outlook_connection_changed means the connectionId is stale: read /v1.0/me again and follow its answer. Never answer an error by sending from another mailbox.",
  annotations: { readOnlyHint: false },
  operation: "send",
  inputSchema: z.toJSONSchema(outlookSendSchema),
  parse: parseWith(outlookSendSchema, "Invalid Outlook message."),
  permission: {
    granted: (scopes) => hasScope(scopes, "Mail.Send") && hasScope(scopes, "User.Read"),
    code: "outlook_send_not_granted",
    detail: "It lacks permission to send mail.",
  },
  approval: {
    connectionChanged:
      "outlook_connection_changed: No Outlook connection has this connectionId. Read /v1.0/me again and send with its connectionId.",
    subject: "Outlook message",
    untouched: "Nothing was sent.",
    card: (input) => ({
      title: "Send Outlook message",
      summary: "Send this exact message from your connected Outlook account.",
      fields: [
        { label: "From", value: input.from },
        { label: "To", value: input.to.join(", ") },
        { label: "Subject", value: input.subject },
        { label: "Body", value: input.body },
      ],
    }),
    invalidCard: {
      title: "Send Outlook message",
      summary: "Invalid message; nothing will be sent.",
    },
  },
  reply,
  // A timeout after Microsoft accepted a message cannot safely be retried automatically.
  failed: () =>
    "Outlook send failed or its outcome is unknown. Check Sent Items before requesting a new approval; do not automatically retry.",
};

export const OUTLOOK_TOOLS: readonly ConnectionTool[] = [read, send];

export const OUTLOOK_READ_ACTION = toolAction(read.name);
export const OUTLOOK_SEND_ACTION = toolAction(send.name);

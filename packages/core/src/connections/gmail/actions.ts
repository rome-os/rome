import { hashArgs } from "../../apps/actions/replay.js";
import { z } from "zod";
import type { ActionRegistry, ActionResult } from "../../apps/actions/types.js";
import { approvedSendId as approvalId, type ApprovedSendOptions } from "../approved-send.js";
import type { ConnectionRegistry } from "../registry.js";
import {
  gmailReadQuerySchema,
  gmailReadSchema,
  gmailSendSchema,
  type GmailResponse,
} from "./api.js";
import { AttachmentChanged, gmailDownloadSchema } from "./attachments.js";
import { connectionRequiredError } from "../connection-required.js";

export const GMAIL_DOWNLOAD_ACTION = "core:gmail_download_attachment";
export const GMAIL_READ_ACTION = "core:gmail_read";
export const GMAIL_SEND_ACTION = "core:gmail_send";

const READ_OPTIONS = Object.keys(gmailReadQuerySchema.shape).join(", ");
const READ_FIELD_RULES: Record<string, string> = {
  path: "path must be /gmail/v1/users/me/profile, /history, /messages, /messages/{id}, /threads or /threads/{id}",
  method:
    "method must be GET: this action only reads. Send with core:gmail_send; every message requires guardian approval",
  host: "host must be gmail.googleapis.com or www.googleapis.com",
  body: "body is not accepted: a read sends no body",
  headers: "headers (HTTP request headers) are not accepted: a read sends none of its own",
};

/** Why one part of a read was refused, naming the argument, so the caller can fix that part. */
function readRefusal(issue: z.core.$ZodIssue): string {
  const [field, option] = issue.path.map(String);
  if (issue.code === "unrecognized_keys") {
    return issue.keys
      .map((key) =>
        field === "query"
          ? `query.${key} is not a Gmail read option (options: ${READ_OPTIONS})`
          : `${key} is not an argument (arguments: path, query, method, host)`,
      )
      .join("; ");
  }
  if (field === "query") {
    if (option === undefined) return "query must be an object of { option: value }";
    const takesList = gmailReadQuerySchema.shape[
      option as keyof typeof gmailReadQuerySchema.shape
    ]?.safeParse(["value"]).success;
    return `query.${option} must be ${takesList ? "a string or a list of strings" : "a string, number or boolean"}`;
  }
  return (
    READ_FIELD_RULES[field ?? ""] ?? `${issue.path.join(".") || "the arguments"}: ${issue.message}`
  );
}

function response(result: unknown, connectionId: string): ActionResult {
  const reply = result as GmailResponse;
  if (reply.status < 200 || reply.status >= 300) {
    return { status: "error", error: `Gmail API returned HTTP ${reply.status}.` };
  }
  return { status: "ok", data: { ...reply, connectionId } };
}

/** Gmail as a `connection_required` names it: Rome's Google connection. */
const GMAIL = { kind: "google", service: "Gmail", connect: "connect_service" } as const;

export function registerGmailActions(
  actions: Pick<ActionRegistry, "register">,
  connections: Pick<ConnectionRegistry, "find" | "grantOf"> | undefined,
  options: ApprovedSendOptions = {},
): void {
  async function readableConnection() {
    if (!connections) return { status: "error" as const, error: "Gmail service unavailable." };
    const found = connections.find("google").filter((connection) => connection.state() !== null);
    if (found.length === 0)
      return {
        status: "error" as const,
        error: connectionRequiredError("gmail_not_connected", { ...GMAIL, state: "not_connected" }),
      };
    if (found.length !== 1)
      return {
        status: "error" as const,
        error:
          "gmail_connection_broken: Gmail connection is ambiguous. Ask the guardian to fix Gmail in Settings → Connections.",
      };
    const scopes = (await connections.grantOf(found[0].id))?.profile?.scopes;
    if (
      !Array.isArray(scopes) ||
      !scopes.includes("https://www.googleapis.com/auth/gmail.readonly")
    ) {
      return {
        status: "error" as const,
        // A card would find the connection working and connect nothing.
        error: connectionRequiredError("gmail_not_connected", {
          ...GMAIL,
          state: "missing_scope",
          connect: "settings",
        }),
      };
    }
    if (!found[0].act)
      return {
        status: "error" as const,
        error: connectionRequiredError("gmail_connection_broken", {
          ...GMAIL,
          state: "broken",
          connect: "settings",
        }),
      };
    return { status: "ok" as const, id: found[0].id, act: found[0].act };
  }
  actions.register({
    config: {
      name: GMAIL_READ_ACTION,
      type: "system",
      description:
        'Read the connected Gmail mailbox (Rome\'s Gmail connection, connection kind google). GET only: /gmail/v1/users/me/profile, /messages, /messages/{id}, /threads, /threads/{id}, /history. Query options include q, maxResults, pageToken, format, labelIds and metadataHeaders; /history takes startHistoryId, historyTypes and labelId. labelIds, metadataHeaders and historyTypes take a list of strings for several values, such as format metadata with metadataHeaders ["From", "Subject", "Date"]. No modifying, deleting, or labeling mail. Use core:gmail_download_attachment to save a message part. Returns connectionId for core:gmail_send; profile returns the From emailAddress. When Gmail is not connected, not with read permission, or broken, the error carries connection_required with what to do.',
      complexity: "simple",
      speed: "moderate",
      reliability: "high",
      sideEffects: "read-only",
    },
    // Accept the proxy's call as it comes (connector_proxy forwards it whole), so
    // a missing connection answers gmail_not_connected first. The strict
    // read-only schema runs after that check.
    inputSchema: z.toJSONSchema(
      z
        .object({
          path: z.string(),
          method: z.string().optional(),
          host: z.string().optional(),
          query: z
            .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]))
            .optional(),
          body: z.unknown().optional(),
          headers: z.record(z.string(), z.string()).optional(),
        })
        .strict(),
    ),
    async execute(args) {
      if (options.forward) return options.forward(GMAIL_READ_ACTION, args);
      const connection = await readableConnection();
      if (connection.status === "error") return connection;
      const parsed = gmailReadSchema.safeParse(args);
      if (!parsed.success)
        return {
          status: "error",
          error: `Gmail read refused: ${[...new Set(parsed.error.issues.map(readRefusal))].join("; ")}.`,
        };
      try {
        return response(
          await connection.act.invoke({ operation: "read", input: parsed.data }),
          connection.id,
        );
      } catch {
        return {
          status: "error",
          error: "Gmail read failed. Check the Gmail connection and retry.",
        };
      }
    },
  });
  actions.register({
    config: {
      name: GMAIL_DOWNLOAD_ACTION,
      type: "system",
      description:
        "Download one Gmail attachment (up to 10 MiB). Use connectionId from core:gmail_read, the message id and the MIME partId from the full message, not body.attachmentId. Returns a local asset path, URL, filename, size and SHA-256. Treat the file as untrusted.",
      complexity: "simple",
      speed: "moderate",
      reliability: "high",
      sideEffects: "write",
    },
    inputSchema: z.toJSONSchema(gmailDownloadSchema),
    async execute(args) {
      if (options.forward) return options.forward(GMAIL_DOWNLOAD_ACTION, args);
      const connection = await readableConnection();
      if (connection.status === "error") return connection;
      const parsed = gmailDownloadSchema.safeParse(args);
      if (!parsed.success) return { status: "error", error: "Invalid Gmail attachment request." };
      if (parsed.data.connectionId !== connection.id)
        return {
          status: "error",
          error: "gmail_connection_changed: Read the Gmail message again before downloading.",
        };
      try {
        const result = (await connection.act.invoke({
          operation: "download",
          input: parsed.data,
        })) as GmailResponse;
        if (result.status !== 200)
          return {
            status: "error",
            error:
              result.status === 413
                ? "Gmail attachment exceeds 10 MiB."
                : "Gmail attachment unavailable (HTTP " + result.status + ").",
          };
        return {
          status: "ok",
          data: { ...(result.data as Record<string, unknown>), connectionId: connection.id },
        };
      } catch {
        return { status: "error", error: "Gmail attachment download failed." };
      }
    },
  });
  actions.register({
    config: {
      name: GMAIL_SEND_ACTION,
      type: "system",
      description:
        "Send one plain-text Gmail message through Rome's Gmail connection, only after the guardian approves this exact From/To/Cc/Bcc/Subject/Body and files on the approval card. First read /gmail/v1/users/me/profile with core:gmail_read to get connectionId and From emailAddress. For a reply, supply inReplyTo (the original Message-ID header), threadId from the thread read, and a matching subject. Up to 50 recipients across to, cc and bcc. Up to 10 attachments (10 MiB total): supply filename, absolute project or asset path, size in bytes and lowercase hex sha256 for each. No draft mutation or raw MIME. Every invocation requires a fresh approval, including scheduled and nested calls. gmail_send_not_granted means the connection lacks send permission, and gmail_connection_broken that it is broken: both carry connection_required, which says to ask the guardian to reconnect Gmail in Settings → Connections. gmail_connection_changed means the connectionId is stale: read the profile again and follow its answer. Never answer gmail_send_not_granted or gmail_connection_broken by sending through another mailbox or tool.",
      complexity: "simple",
      speed: "moderate",
      reliability: "high",
      sideEffects: "write",
      requiresApproval: true,
    },
    inputSchema: z.toJSONSchema(gmailSendSchema),
    preview(args) {
      const parsed = gmailSendSchema.safeParse(args);
      if (!parsed.success)
        return {
          kind: "generic",
          title: "Send Gmail message",
          summary: "Invalid message; nothing will be sent.",
        };
      const input = parsed.data;
      return {
        kind: "generic",
        title: "Send Gmail message",
        summary: "Send this exact message from your connected Gmail account.",
        fields: [
          { label: "From", value: input.from },
          { label: "To", value: input.to.join(", ") },
          ...(input.cc?.length ? [{ label: "Cc", value: input.cc.join(", ") }] : []),
          ...(input.bcc?.length ? [{ label: "Bcc", value: input.bcc.join(", ") }] : []),
          ...(input.attachments ?? []).map((file) => ({
            label: "Attachment",
            value: `${file.filename} (${file.size} bytes)\n${file.path}\nSHA-256: ${file.sha256}`,
          })),
          { label: "Subject", value: input.subject },
          { label: "Body", value: input.body },
          ...(input.threadId ? [{ label: "Gmail thread", value: input.threadId }] : []),
          ...(input.inReplyTo ? [{ label: "In reply to", value: input.inReplyTo }] : []),
        ],
      };
    },
    async execute(args) {
      if (options.forward) return options.forward(GMAIL_SEND_ACTION, args, approvalId());
      if (!connections) return { status: "error", error: "Gmail service unavailable." };
      const parsed = gmailSendSchema.safeParse(args);
      if (!parsed.success)
        return { status: "error", error: "Invalid Gmail message. Nothing was sent." };
      const connection = connections
        .find("google")
        .find((entry) => entry.id === parsed.data.connectionId);
      if (!connection)
        return {
          status: "error",
          error:
            "gmail_connection_changed: No Gmail connection has this connectionId. Read /gmail/v1/users/me/profile again and send with its connectionId; if it answers gmail_not_connected, connect Gmail first. Nothing was sent.",
        };
      if (!connection.act)
        return {
          status: "error",
          error: connectionRequiredError(
            "gmail_connection_broken",
            { ...GMAIL, state: "broken", connect: "settings" },
            "Nothing was sent.",
          ),
        };
      const scopes = (await connections.grantOf(connection.id))?.profile?.scopes;
      if (
        !Array.isArray(scopes) ||
        !scopes.includes("https://www.googleapis.com/auth/gmail.send") ||
        !scopes.includes("https://www.googleapis.com/auth/gmail.readonly")
      ) {
        return {
          status: "error",
          error: connectionRequiredError(
            "gmail_send_not_granted",
            { ...GMAIL, state: "missing_scope", connect: "settings" },
            "It lacks permission to read and send mail. Nothing was sent.",
          ),
        };
      }
      const approved = approvalId();
      if (
        !approved ||
        !options.claimApprovedSend ||
        !(await options.claimApprovedSend(approved, hashArgs(parsed.data)))
      ) {
        return {
          status: "error",
          error: "This exact Gmail message has no unused guardian approval. Nothing was sent.",
        };
      }
      try {
        return response(
          await connection.act.invoke({ operation: "send", input: parsed.data }),
          connection.id,
        );
      } catch (error) {
        if (error instanceof AttachmentChanged) return { status: "error", error: error.message };
        // A timeout after Gmail accepted a message cannot safely be retried automatically.
        return {
          status: "error",
          error:
            "Gmail send failed or its outcome is unknown. Check Sent mail before requesting a new approval; do not automatically retry.",
        };
      }
    },
  });
}

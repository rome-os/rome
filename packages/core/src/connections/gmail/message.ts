// A message Rome sends through Gmail: what may be in it, and its MIME text.

import { randomUUID } from "node:crypto";
import mime from "mime";
import { z } from "zod";
import type { GmailPost } from "./api.js";
import { gmailAttachments, GMAIL_UPLOAD_TIMEOUT_MS } from "./attachments.js";

const email = z.email().regex(/^[^\s<>(),;:\\"\r\n]+@[^\s<>(),;:\\"\r\n]+$/);
// A pattern and not a refinement, so that the tool's JSON schema says it too.
const headerLine = z
  .string()
  .max(998)
  .regex(/^[^\x00-\x1f\x7f]*$/);
export const gmailMessageSchema = z
  .object({
    to: z.array(email).min(1).max(50),
    cc: z.array(email).max(50).optional(),
    bcc: z.array(email).max(50).optional(),
    attachments: gmailAttachments.optional(),
    subject: headerLine,
    body: z.string().max(1_000_000),
    inReplyTo: headerLine.regex(/^<[^<>\s]+>$/).optional(),
    threadId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional(),
  })
  .strict()
  .refine((input) => input.to.length + (input.cc?.length ?? 0) + (input.bcc?.length ?? 0) <= 50, {
    error: "more than 50 recipients across to, cc and bcc. Nothing was sent",
  });
export type GmailMessage = z.infer<typeof gmailMessageSchema>;

function foldedBase64(bytes: Buffer): string {
  return (
    bytes
      .toString("base64")
      .match(/.{1,76}/g)
      ?.join("\r\n") ?? ""
  );
}

/** Caller-supplied MIME could add recipients or parts the guardian never saw. */
function mimeOf(from: string, input: GmailMessage, files: readonly Buffer[]): string {
  const parts = [
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    foldedBase64(Buffer.from(input.body, "utf8")),
  ];
  if (input.attachments) {
    const boundary = "rome-" + randomUUID();
    parts.unshift(`Content-Type: multipart/mixed; boundary="${boundary}"`, "", `--${boundary}`);
    for (const [index, file] of input.attachments.entries()) {
      const type = mime.getType(file.filename) ?? "application/octet-stream";
      const name = /^[ -~]+$/.test(file.filename)
        ? `filename="${file.filename}"`
        : `filename*=UTF-8''${encodeURIComponent(file.filename).replace(/['()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16))}`;
      parts.push(
        `--${boundary}`,
        `Content-Type: ${type}`,
        "Content-Transfer-Encoding: base64",
        "Content-Disposition: attachment;",
        ` ${name}`,
        "",
        foldedBase64(files[index]!),
      );
    }
    parts.push(`--${boundary}--`, "");
  }
  const subject =
    input.subject
      .match(/.{1,10}/gsu)
      ?.map((part) => `=?UTF-8?B?${Buffer.from(part, "utf8").toString("base64")}?=`)
      .join("\r\n ") ?? "";
  return [
    `From: ${from}`,
    `To: ${input.to.join(",\r\n ")}`,
    ...(input.cc?.length ? [`Cc: ${input.cc.join(",\r\n ")}`] : []),
    ...(input.bcc?.length ? [`Bcc: ${input.bcc.join(",\r\n ")}`] : []),
    `Subject: ${subject}`,
    ...(input.inReplyTo
      ? [`In-Reply-To: ${input.inReplyTo}`, `References: ${input.inReplyTo}`]
      : []),
    "MIME-Version: 1.0",
    ...parts,
  ].join("\r\n");
}

/** The one request that sends `input` from the address `from`. `files` are the
 *  bytes of its attachments, in order. */
export function sendRequest(
  from: string,
  input: GmailMessage,
  files: readonly Buffer[],
): { path: string; query?: Record<string, string>; post: GmailPost } {
  const message = mimeOf(from, input, files);
  const path = "/gmail/v1/users/me/messages/send";
  const metadata = input.threadId ? { threadId: input.threadId } : {};
  if (!input.attachments) {
    const raw = Buffer.from(message).toString("base64url");
    return { path, post: { body: { raw, ...metadata } } };
  }
  // Gmail's upload endpoint takes the RFC 822 message directly, without another
  // layer of base64. The metadata part keeps a reply in its thread.
  const boundary = "upload-" + randomUUID();
  const body = [
    `--${boundary}`,
    "Content-Type: application/json; charset=UTF-8",
    "",
    JSON.stringify(metadata),
    `--${boundary}`,
    "Content-Type: message/rfc822",
    "",
    message,
    `--${boundary}--`,
    "",
  ].join("\r\n");
  return {
    path: "/upload" + path,
    query: { uploadType: "multipart" },
    post: {
      body,
      contentType: `multipart/related; boundary="${boundary}"`,
      timeoutMs: GMAIL_UPLOAD_TIMEOUT_MS,
    },
  };
}

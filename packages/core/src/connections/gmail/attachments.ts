import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { openRegularFile, resolveShowablePath, storeAssetBytes } from "../../assets/store.js";
import { getAssetsDir, getProjectsRoot } from "../../paths.js";
import type { GmailResponse } from "./schemas.js";

// A 10 MiB attachment takes about 115 seconds at 1 Mbit/s after MIME encoding.
export const GMAIL_UPLOAD_TIMEOUT_MS = 150_000;
const MAX_BYTES = 10 * 1024 * 1024;
const filename = z
  .string()
  .min(1)
  .max(180)
  .regex(/^[^/\\":\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u)
  .refine(
    (name) =>
      name.trim() === name &&
      name !== "." &&
      name !== ".." &&
      Buffer.byteLength(name) <= 255 &&
      !/\p{Cs}/u.test(name),
  );

export const gmailAttachments = z
  .array(
    z.strictObject({
      filename,
      path: z
        .string()
        .max(4096)
        .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u)
        .refine(isAbsolute),
      size: z.int().min(0).max(MAX_BYTES),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
    }),
  )
  .min(1)
  .max(10)
  .refine((files) => files.reduce((sum, file) => sum + file.size, 0) <= MAX_BYTES);

export class AttachmentChanged extends Error {}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Only send the bytes the guardian approved, even if the file changed while the card was open. */
export async function approvedBytes(
  file: z.infer<typeof gmailAttachments>[number],
): Promise<Buffer> {
  try {
    const resolved = await resolveShowablePath(file.path, [getProjectsRoot(), getAssetsDir()]);
    const { handle, size } = await openRegularFile(resolved);
    try {
      if (size !== file.size) throw new AttachmentChanged();
      const bytes = Buffer.alloc(size);
      const { bytesRead } = await handle.read(bytes, 0, size, 0);
      if (bytesRead !== size || sha256(bytes) !== file.sha256) throw new AttachmentChanged();
      return bytes;
    } finally {
      await handle.close();
    }
  } catch {
    throw new AttachmentChanged(
      "An attachment was refused, unavailable or changed. Nothing was sent. Check the files and request fresh approval.",
    );
  }
}

export const gmailPartSchema = z.strictObject({
  messageId: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  partId: z
    .string()
    .max(256)
    .regex(/^(?:\d+(?:\.\d+)*)?$/),
});
export const gmailDownloadSchema = gmailPartSchema.safeExtend({ connectionId: z.string().min(1) });

const partSchema = z.object({
  partId: z.string().optional(),
  filename: z.string().optional(),
  body: z.unknown(),
  parts: z.array(z.unknown()).optional(),
});
const bodySchema = z.object({
  size: z.int().nonnegative(),
  attachmentId: z
    .string()
    .regex(/^[a-zA-Z0-9_-]+$/)
    .optional(),
  data: z.string().optional(),
});

/** Gmail keeps small files in the message itself and larger ones behind an attachment id. */
export async function downloadAttachment(
  input: z.infer<typeof gmailPartSchema>,
  get: (path: string) => Promise<GmailResponse>,
): Promise<GmailResponse> {
  const path = "/gmail/v1/users/me/messages/" + input.messageId;
  const message = await get(path);
  if (message.status !== 200) return message;
  const pending = [z.object({ payload: z.unknown() }).parse(message.data).payload];
  while (pending.length) {
    const part = partSchema.parse(pending.pop());
    if (part.partId !== input.partId) {
      pending.push(...(part.parts ?? []));
      continue;
    }
    const body = bodySchema.parse(part.body);
    if (body.size > MAX_BYTES) return { status: 413, data: null, headers: {} };
    let content = body;
    if (body.attachmentId) {
      const attachment = await get(path + "/attachments/" + body.attachmentId);
      if (attachment.status !== 200) return attachment;
      content = bodySchema.parse(attachment.data);
    }
    const data = content.data ?? (content.size === 0 ? "" : undefined);
    if (
      content.size !== body.size ||
      data === undefined ||
      data.length > 4 * Math.ceil(body.size / 3)
    ) {
      throw new Error("Invalid Gmail attachment size");
    }
    const bytes = Buffer.from(data, "base64url");
    const encoded = bytes.toString("base64url");
    if (
      bytes.length !== body.size ||
      (data !== encoded && data !== encoded.padEnd(4 * Math.ceil(body.size / 3), "="))
    ) {
      throw new Error("Invalid Gmail attachment data");
    }
    const name = filename.safeParse(part.filename).data ?? "attachment.bin";
    const asset = await storeAssetBytes(bytes, name, { maxBytes: MAX_BYTES });
    return {
      status: 200,
      headers: {},
      data: {
        filename: name,
        path: asset.path,
        url: asset.url,
        size: asset.size,
        sha256: sha256(bytes),
      },
    };
  }
  return { status: 404, data: null, headers: {} };
}

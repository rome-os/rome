import { Data, Effect } from "effect";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { openRegularFile, resolveShowablePath, storeAssetBytes } from "../../assets/store.js";
import { getAssetsDir, getProjectsRoot } from "../../paths.js";
import type { Mailbox } from "./api.js";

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
    { error: "is not a file name that can be sent. Nothing was sent" },
  );

export const gmailAttachments = z
  .array(
    z.strictObject({
      filename,
      path: z
        .string()
        .max(4096)
        .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u)
        .refine(isAbsolute, { error: "must be an absolute path. Nothing was sent" }),
      size: z.int().min(0).max(MAX_BYTES),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
    }),
  )
  .min(1)
  .max(10)
  .refine((files) => files.reduce((sum, file) => sum + file.size, 0) <= MAX_BYTES, {
    error: "the files are over 10 MiB together. Nothing was sent",
  });

/** A file to send was refused, is gone, or is not what the guardian approved. */
export class AttachmentChanged extends Data.TaggedError("AttachmentChanged")<{
  readonly cause: unknown;
}> {}

/** What Gmail or the disk gave for a file is not one Rome can save. */
export class NotSaved extends Data.TaggedError("NotSaved")<{ readonly cause: unknown }> {}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The bytes the guardian approved. Fails when the file is not those bytes any
 *  more, even if it changed while the card was open. */
export const approvedBytes = (
  file: z.infer<typeof gmailAttachments>[number],
): Effect.Effect<Buffer, AttachmentChanged> =>
  Effect.acquireUseRelease(
    Effect.tryPromise(async () =>
      openRegularFile(await resolveShowablePath(file.path, [getProjectsRoot(), getAssetsDir()])),
    ),
    ({ handle, size }) =>
      Effect.tryPromise(async () => {
        if (size !== file.size) throw new Error("another size");
        const bytes = Buffer.alloc(size);
        const { bytesRead } = await handle.read(bytes, 0, size, 0);
        if (bytesRead !== size || sha256(bytes) !== file.sha256) throw new Error("other bytes");
        return bytes;
      }),
    // The bytes are read and checked by now, so a file that will not close costs nothing.
    ({ handle }) => Effect.ignore(Effect.tryPromise(() => handle.close())),
  ).pipe(Effect.mapError((cause) => new AttachmentChanged({ cause })));

export const gmailDownloadSchema = z.strictObject({
  messageId: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  partId: z
    .string()
    .max(256)
    .regex(/^(?:\d+(?:\.\d+)*)?$/),
});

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

/** The part `partId` of a message, or nothing when it has none. Throws when the
 *  message is not what Gmail documents. */
function partOf(message: unknown, partId: string) {
  const pending = [z.object({ payload: z.unknown() }).parse(message).payload];
  while (pending.length) {
    const part = partSchema.parse(pending.pop());
    if (part.partId === partId) return { ...part, body: bodySchema.parse(part.body) };
    pending.push(...(part.parts ?? []));
  }
  return undefined;
}

/** The bytes in `content`, which must be the `size` the message named. */
function bytesOf(content: z.infer<typeof bodySchema>, size: number): Buffer {
  const data = content.data ?? (content.size === 0 ? "" : undefined);
  if (content.size !== size || data === undefined || data.length > 4 * Math.ceil(size / 3))
    throw new Error("Invalid Gmail attachment size");
  const bytes = Buffer.from(data, "base64url");
  const encoded = bytes.toString("base64url");
  if (
    bytes.length !== size ||
    (data !== encoded && data !== encoded.padEnd(4 * Math.ceil(size / 3), "="))
  )
    throw new Error("Invalid Gmail attachment data");
  return bytes;
}

const checked = <A>(read: () => A) =>
  Effect.try({ try: read, catch: (cause) => new NotSaved({ cause }) });

/** Saves a part of a message as an asset. Answers the asset, or the HTTP status
 *  it could not be had with, 413 for one over the limit. */
export const downloadAttachment = Effect.fnUntraced(function* (
  mailbox: Mailbox,
  { messageId, partId }: z.infer<typeof gmailDownloadSchema>,
) {
  const path = "/gmail/v1/users/me/messages/" + messageId;
  const message = yield* mailbox.request(path);
  if (message.status !== 200) return { status: message.status };
  const part = yield* checked(() => partOf(message.data, partId));
  if (!part) return { status: 404 };
  const { size, attachmentId } = part.body;
  if (size > MAX_BYTES) return { status: 413 };
  // Gmail keeps small files in the message itself and larger ones behind an id.
  let content = part.body;
  if (attachmentId) {
    const attachment = yield* mailbox.request(path + "/attachments/" + attachmentId);
    if (attachment.status !== 200) return { status: attachment.status };
    content = yield* checked(() => bodySchema.parse(attachment.data));
  }
  const bytes = yield* checked(() => bytesOf(content, size));
  const name = filename.safeParse(part.filename).data ?? "attachment.bin";
  const asset = yield* Effect.tryPromise({
    try: () => storeAssetBytes(bytes, name, { maxBytes: MAX_BYTES }),
    catch: (cause) => new NotSaved({ cause }),
  });
  return {
    status: 200,
    file: {
      filename: name,
      path: asset.path,
      url: asset.url,
      size: asset.size,
      sha256: sha256(bytes),
    },
  };
});

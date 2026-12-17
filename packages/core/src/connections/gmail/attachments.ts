import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { openRegularFile, resolveShowablePath } from "../../assets/store.js";
import { getAssetsDir, getProjectsRoot } from "../../paths.js";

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

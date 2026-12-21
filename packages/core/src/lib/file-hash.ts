import { createHash } from "node:crypto";
import { createReadStream, type Stats } from "node:fs";
import { stat } from "node:fs/promises";

/** The SHA-256 of the file at `path`, as lowercase hex, read as a stream. */
export async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * Whether the file at `path` differs from the copy a link opens, by its bytes:
 * a different size, else a different SHA-256 from `hash`. Never its modified
 * time, which a copy or a checkout changes with the same bytes. False when
 * the file is gone or the link does not say what it copied.
 */
export async function differsFromCopy(
  path: string,
  copy: { size: number | null; sourceHash: string | null },
  hash: (path: string, info: Stats) => Promise<string> = (file) => sha256OfFile(file),
): Promise<boolean> {
  if (copy.sourceHash === null) return false;
  try {
    const info = await stat(path);
    if (copy.size !== null && info.size !== copy.size) return true;
    return (await hash(path, info)) !== copy.sourceHash;
  } catch {
    return false;
  }
}

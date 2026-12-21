import { randomBytes } from "node:crypto";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { describeFile } from "@rome/api-types/file-kinds";
import type { SharedFile } from "@rome/api-types/shares";
import type { StoredAsset } from "../assets/store.js";
import { createLogger } from "../logger.js";
import { getAssetsDir } from "../paths.js";

const log = createLogger("shared-files");

/** A copy's name in the asset store, as `assets/store.ts` makes it. */
const ASSET_NAME = /^[0-9a-f]{32}\.[a-z0-9]{1,8}$/;

/**
 * What a file link keeps in `shared_chats.snapshot`: the file as the public
 * page describes it, and the copy in the asset store it opens. The copy is
 * the link's own, made when the file was shared or last updated, so it goes
 * when the link is updated or revoked.
 */
export interface SharedFileSnapshot extends SharedFile {
  asset: string;
  /**
   * The SHA-256 of the bytes copied, which the file's own bytes are compared
   * with to tell whether it changed since. Null for a copy that has none.
   */
  sourceHash: string | null;
}

/** A 256-bit URL-safe bearer token: the link is the credential, as for a chat link. */
export function newShareToken(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * The snapshot of a link to `copy`, the file named `name` as it was just now,
 * whose bytes hash to `sourceHash`.
 */
export function sharedFileSnapshot(
  copy: StoredAsset,
  name: string,
  sourceHash: string,
): SharedFileSnapshot {
  const described = describeFile(name);
  return {
    asset: copy.fileName,
    sourceHash,
    name,
    mimeType: described.mimeType,
    fileKind: described.kind,
    size: copy.size,
    copiedAt: new Date().toISOString(),
  };
}

/** A file link's stored snapshot, or null when it is not one. */
export function parseSharedFile(snapshot: string): SharedFileSnapshot | null {
  try {
    const parsed = JSON.parse(snapshot) as Partial<SharedFileSnapshot> | null;
    if (
      !parsed ||
      typeof parsed.asset !== "string" ||
      !ASSET_NAME.test(parsed.asset) ||
      typeof parsed.name !== "string" ||
      typeof parsed.size !== "number"
    ) {
      return null;
    }
    const described = describeFile(parsed.name);
    return {
      asset: parsed.asset,
      name: parsed.name,
      mimeType: described.mimeType,
      fileKind: described.kind,
      size: parsed.size,
      copiedAt: typeof parsed.copiedAt === "string" ? parsed.copiedAt : "",
      sourceHash: typeof parsed.sourceHash === "string" ? parsed.sourceHash : null,
    };
  } catch {
    return null;
  }
}

/** Where a file link's copy lies. */
export function sharedCopyPath(snapshot: SharedFileSnapshot): string {
  return join(getAssetsDir(), snapshot.asset);
}

/**
 * Deletes the copy a file link opened, once the link opens another or none.
 * A copy already gone is no error.
 */
export async function removeSharedCopy(snapshot: string): Promise<void> {
  const file = parseSharedFile(snapshot);
  if (!file) return;
  await unlink(sharedCopyPath(file)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") {
      log.warn("could not delete a shared file's old copy", {
        asset: file.asset,
        error: error.message,
      });
    }
  });
}

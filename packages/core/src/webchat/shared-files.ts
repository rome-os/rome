import { randomBytes } from "node:crypto";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { describeFile } from "@rome/api-types/file-kinds";
import type { OutputShareRefusal, SharedFile } from "@rome/api-types/shares";
import {
  AssetSourceError,
  AssetTooLargeError,
  type StoredAsset,
  storeAssetFromPath,
} from "../assets/store.js";
import { sha256OfFile } from "../lib/file-hash.js";
import { createLogger } from "../logger.js";
import { getAssetsDir } from "../paths.js";
import type { WebChatRepository } from "./repository.js";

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
  sourceHash: string | null,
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

/**
 * A copy a chat link carries, one of `files` in its `shared_chats.snapshot`.
 * It is the link's own, as a file link's copy is.
 */
export interface ChatShareFileCopy extends SharedFileSnapshot {
  /** `<n>.<ext>`: names it in the link's public addresses. */
  id: string;
  /** Every path the messages link it by, as `fileOfChatLink` reads them. */
  links: string[];
}

/** The copies a chat link's stored snapshot carries; none for a file link's. */
export function chatShareCopies(snapshot: unknown): ChatShareFileCopy[] {
  const files = (snapshot as { files?: unknown } | null)?.files;
  if (!Array.isArray(files)) return [];
  return files.flatMap((stored: Partial<ChatShareFileCopy> | null) => {
    const file = sharedFileOf(stored);
    return file && typeof stored?.id === "string" && Array.isArray(stored.links)
      ? [{ ...file, id: stored.id, links: stored.links }]
      : [];
  });
}

/** A file link's stored snapshot, or null when it is not one. */
export function parseSharedFile(snapshot: string): SharedFileSnapshot | null {
  try {
    return sharedFileOf(JSON.parse(snapshot) as Partial<SharedFileSnapshot> | null);
  } catch {
    return null;
  }
}

function sharedFileOf(parsed: Partial<SharedFileSnapshot> | null): SharedFileSnapshot | null {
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
}

/** Where a link's copy lies. */
export function sharedCopyPath(snapshot: SharedFileSnapshot): string {
  return join(getAssetsDir(), snapshot.asset);
}

/** The copies a link's stored snapshot names: a file link's one, or the files a chat link carries. */
export function sharedCopies(snapshot: string): SharedFileSnapshot[] {
  const file = parseSharedFile(snapshot);
  if (file) return [file];
  try {
    return chatShareCopies(JSON.parse(snapshot));
  } catch {
    // A snapshot that does not parse names no copy.
    return [];
  }
}

/** Deletes the copies a link's stored snapshot names, once the link opens others or none. */
export async function removeSharedCopies(snapshot: string): Promise<void> {
  await removeCopies(sharedCopies(snapshot));
}

/** Deletes copies `files`. A copy already gone is no error. */
export async function removeCopies(files: readonly SharedFileSnapshot[]): Promise<void> {
  for (const file of files) {
    await unlink(sharedCopyPath(file)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") {
        log.warn("could not delete a share link's copy", {
          asset: file.asset,
          error: error.message,
        });
      }
    });
  }
}

/** A file a link copies: the path read, the name the page shows, and its one-link key. */
export interface FileShareSource {
  /** The real path to copy. */
  path: string;
  name: string;
  /** One per file, so the file keeps one live link whichever chat shares it. */
  key: string;
}

/** What sharing a file came to. */
export type FileShareOutcome =
  | { kind: "shared"; id: string; updated: boolean }
  /** The file already has link `id`, and `update` did not ask to give it a new copy. */
  | { kind: "conflict"; id: string }
  | { kind: "refused"; reason: OutputShareRefusal }
  /** A link that went while it was being made: asking again succeeds. */
  | { kind: "retry" };

type SharedFileRepo = Pick<
  WebChatRepository,
  "getLiveSharedFile" | "updateSharedFile" | "createSharedChat"
>;

/**
 * Gives `source` a link made from chat `chatId`, or gives its live link a copy
 * of it as it is now when `update` says so. `refuseCopy` checks the real path
 * the copy was read from, which may have changed since the file was checked.
 * docs/domains/chats.md#share-link
 */
export async function shareFile(
  repo: SharedFileRepo,
  input: {
    chatId: string;
    source: FileShareSource;
    update: boolean;
    refuseCopy?: (realPath: string) => Promise<OutputShareRefusal | null>;
  },
): Promise<FileShareOutcome> {
  const { source } = input;
  const existing = await repo.getLiveSharedFile(source.key);
  if (existing && !input.update) return { kind: "conflict", id: existing.id };

  let copy: StoredAsset;
  try {
    copy = await storeAssetFromPath(source.path);
  } catch (error) {
    if (error instanceof AssetTooLargeError) return { kind: "refused", reason: "too_large" };
    // Gone since it was checked.
    if (error instanceof AssetSourceError) return { kind: "refused", reason: "missing" };
    throw error;
  }
  const refused = copy.sourcePath ? await input.refuseCopy?.(copy.sourcePath) : null;
  if (refused) {
    await unlink(copy.path).catch(() => undefined);
    return { kind: "refused", reason: refused };
  }
  // The copy's bytes, which the file is compared with to tell it changed.
  const sourceHash = await sha256OfFile(copy.path);
  const snapshot = JSON.stringify(sharedFileSnapshot(copy, source.name, sourceHash));

  if (existing) {
    const before = await repo.updateSharedFile(existing.id, { title: source.name, snapshot });
    if (before) {
      await removeSharedCopies(before.snapshot);
      return { kind: "shared", id: existing.id, updated: true };
    }
    // Revoked meanwhile: the file has no link now, so it gets a new one.
  }
  const id = newShareToken();
  const created = await repo.createSharedChat({
    id,
    sessionId: input.chatId,
    title: source.name,
    snapshot,
    layout: "[]",
    projectPath: null,
    kind: "file",
    sourceKey: source.key,
  });
  if (!created) {
    // Another request shared the same file first.
    await removeSharedCopies(snapshot);
    const winner = await repo.getLiveSharedFile(source.key);
    return winner ? { kind: "conflict", id: winner.id } : { kind: "retry" };
  }
  return { kind: "shared", id, updated: false };
}

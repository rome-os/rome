import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { isAssetFile } from "@rome/api-types/chat-file-links";
import { describeFile } from "@rome/api-types/file-kinds";
import type { ChatShareFile, ChatShareFileRefusal } from "@rome/api-types/shares";
import {
  AssetSourceError,
  AssetTooLargeError,
  isSensitiveName,
  MAX_ASSET_BYTES,
  resolveShowablePath,
  type StoredAsset,
  storeAssetFromPath,
} from "../assets/store.js";
import { ChatOutputs, type ShownCopy } from "../chats/outputs/chat-outputs.js";
import { ChatOutputsRepository } from "../chats/outputs/repository.js";
import type { DrizzleDb } from "../db/index.js";
import { createLogger } from "../logger.js";
import { getAssetsDir, getProfileMemoryDir, getProjectsRoot } from "../paths.js";
import { fileLinksIn, uploadsIn } from "./message-file-links.js";
import {
  type ChatShareFileCopy,
  removeCopies,
  type SharedFileSnapshot,
  sharedFileSnapshot,
} from "./shared-files.js";

const log = createLogger("chat-share-files");

/** A stored message, as sharing reads it. */
export interface ShareSourceMessage {
  id: string;
  turnId?: string | null;
  role: string;
  content: string;
  createdAt: Date;
}

/** The chat whose turns are shared. */
export interface ShareSourceChat {
  id: string;
  /** A chat on a connection is read only on the dashboard: it shares no file. */
  onConnection: boolean;
  /** All its messages, not only the picked ones. */
  messages: readonly ShareSourceMessage[];
}

interface FileSource {
  path: string;
  size: number;
  /** A project file: what is copied must still be inside the projects folder. */
  inProjects?: boolean;
}

/** A file the picked messages link: what share mode shows, and what to copy. */
interface LinkedFile {
  id: string;
  name: string;
  /** Every path the messages link it by. */
  links: string[];
  /** The path that tells it from another of its name: a project file's route, else its first link. */
  link: string;
  /** What the copy is made from, or why there is none. */
  source: FileSource | { refused: ChatShareFileRefusal };
}

/** What copying the asked files came to. */
export type ChatShareCopies =
  | { files: ChatShareFileCopy[] }
  | { refused: ChatShareFileRefusal; name: string | null };

/**
 * The files the picked messages of a chat link or show, and the copies a chat
 * link carries of them. docs/domains/chats.md#share-link
 */
export class ChatShareFiles {
  private readonly records: ChatOutputsRepository;
  private readonly outputs: ChatOutputs;

  constructor(db: DrizzleDb) {
    this.records = new ChatOutputsRepository(db);
    this.outputs = new ChatOutputs({
      repo: this.records,
      messages: async () => [],
      chat: async () => null,
    });
  }

  /** The files turns `turnIds` link, in the order they appear. `host` is the instance's own. */
  async list(
    chat: ShareSourceChat,
    turnIds: ReadonlySet<string>,
    host?: string,
  ): Promise<ChatShareFile[]> {
    return (await this.linkedFiles(chat, turnIds, host)).map(({ id, name, link, source }) => ({
      id,
      name,
      link,
      fileKind: describeFile(name).kind,
      size: "refused" in source ? null : source.size,
      reason: "refused" in source ? source.refused : null,
    }));
  }

  /**
   * Copies the files `ids` of turns `turnIds`, each checked again now. One that
   * cannot be copied leaves no copy at all, so a link never lacks a file its
   * owner was told it carries.
   */
  async copy(
    chat: ShareSourceChat,
    turnIds: ReadonlySet<string>,
    ids: ReadonlySet<string>,
    host?: string,
  ): Promise<ChatShareCopies> {
    if (ids.size === 0) return { files: [] };
    const asked = (await this.linkedFiles(chat, turnIds, host)).filter((file) => ids.has(file.id));
    if (asked.length < ids.size) return { refused: "missing", name: null };
    const files: ChatShareFileCopy[] = [];
    const refuse = async (refused: ChatShareFileRefusal, name: string) => {
      await removeCopies(files);
      return { refused, name };
    };
    for (const file of asked) {
      if ("refused" in file.source) return refuse(file.source.refused, file.name);
      const copied = await this.copyOf(file.source, file.name).catch(async (error) => {
        await removeCopies(files);
        throw error;
      });
      if (typeof copied === "string") return refuse(copied, file.name);
      const extension = copied.asset.slice(copied.asset.lastIndexOf("."));
      files.push({ ...copied, id: `${files.length + 1}${extension}`, links: file.links });
    }
    return { files };
  }

  private async copyOf(
    { path, inProjects }: FileSource,
    name: string,
  ): Promise<SharedFileSnapshot | ChatShareFileRefusal> {
    let copy: StoredAsset;
    try {
      copy = await storeAssetFromPath(path);
    } catch (error) {
      if (error instanceof AssetTooLargeError) return "too_large";
      // Gone since it was checked.
      if (error instanceof AssetSourceError) return "missing";
      throw error;
    }
    const snapshot = sharedFileSnapshot(copy, name, null);
    if (!copy.sourcePath) return snapshot;
    // The path may lead to another file since the check. This is the one it read.
    const refused = inProjects
      ? await this.outputs.projectCopyRefusal(copy.sourcePath)
      : (await this.outputs.isInMemory(copy.sourcePath))
        ? "memory"
        : null;
    if (!refused) return snapshot;
    await removeCopies([snapshot]);
    return refused;
  }

  private async linkedFiles(
    chat: ShareSourceChat,
    turnIds: ReadonlySet<string>,
    host: string | undefined,
  ): Promise<LinkedFile[]> {
    /** Each link's label where it reads as the file's name, else "". */
    const links = new Map<string, string>();
    for (const message of chat.messages) {
      if (message.role === "trace" || !message.turnId || !turnIds.has(message.turnId)) continue;
      for (const { label, file } of fileLinksIn(message, host)) {
        const path = assetUrlOf(file) ?? file;
        if (!links.get(path)) links.set(path, namesFile(label, path) ? label : "");
        // The page looks a file up by its link as written.
        if (path !== file && !links.has(file)) links.set(file, "");
      }
    }
    if (links.size === 0) return [];
    const assets = [...links.keys()].filter(isAssetFile);
    if (assets.length > 0) this.readBack(chat);
    // What the owner attached anywhere in the chat, by the name it was
    // uploaded with: the store keeps only its extension.
    const attached = new Map(
      chat.messages
        .filter((message) => message.role === "user")
        .flatMap((message) => uploadsIn(message.content).map(({ name, url }) => [url, name])),
    );
    const shown = await this.shownCopies(assets);

    const files = new Map<string, LinkedFile>();
    for (const [link, label] of links) {
      const asset = assetUrlOf(link);
      const found = asset
        ? await this.asset(asset, label || links.get(asset) || "", shown, attached)
        : await this.localFile(link);
      const same = files.get(found.key);
      if (same) {
        same.links.push(link);
        continue;
      }
      files.set(found.key, {
        id: createHash("sha256").update(found.key).digest("hex").slice(0, 24),
        name: found.name,
        links: [link],
        link: found.route ?? link,
        source: chat.onConnection ? { refused: "on_connection" } : found.source,
      });
    }
    return [...files.values()];
  }

  /**
   * Reads back what a chat from before outputs were recorded showed, so a copy
   * of a memory file is known as one. The Outputs tab does it in the background.
   */
  private readBack(chat: ShareSourceChat): void {
    const since = this.records.recordingSince();
    if (this.records.needingBackfill([chat.id], since).length === 0) return;
    try {
      this.records.backfill(chat.id, chat.messages, since);
    } catch (error) {
      log.warn("could not read back a shared chat's earlier outputs", {
        sessionId: chat.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * The records of stored files `urls`, and of the stored files those were
   * copied from: an agent can show a stored file again, as another one.
   */
  private async shownCopies(urls: readonly string[]): Promise<Map<string, ShownCopy>> {
    const shown = new Map<string, ShownCopy>();
    const asked = new Set<string>();
    let next = [...urls];
    while (next.length > 0) {
      for (const url of next) asked.add(url);
      const found = await this.outputs.shownCopies(next);
      for (const [url, copy] of found) shown.set(url, copy);
      const sources = [...found.values()].map(({ source }) => source && assetUrlOf(source));
      next = [...new Set(sources)].filter((url): url is string => !!url && !asked.has(url));
    }
    return shown;
  }

  /**
   * Stored file `url`: an upload of this chat, or a copy the agent showed,
   * whose record names the file it copied. A copy of a memory file is
   * memory's, so one with no record may not be shared, and a copy of a stored
   * file may be only where that one may.
   */
  private async asset(
    url: string,
    label: string,
    shown: ReadonlyMap<string, ShownCopy>,
    attached: ReadonlyMap<string, string>,
  ) {
    let name = attached.get(url) || shown.get(url)?.name || label || basename(url);
    const found = (source: LinkedFile["source"]) => ({ key: url, name, route: null, source });
    const seen = new Set<string>();
    for (let from: string | null = url; from; ) {
      if (seen.has(from)) return found({ refused: "unknown_source" });
      seen.add(from);
      const record = shown.get(from);
      const upload = attached.get(from);
      const refused: ChatShareFileRefusal | null = record ? record.refused : "unknown_source";
      if (refused && !(refused === "unknown_source" && upload)) return found({ refused });
      // The store names a file by its id, so the first name it had is the one that says what it is.
      name = upload || (from === url ? name : record?.name || name);
      if (isSensitiveName(name)) return found({ refused: "sensitive" });
      from = !upload && record?.source ? assetUrlOf(record.source) : null;
    }
    return found(await sourceAt(join(getAssetsDir(), basename(url))));
  }

  /** The file at a project or memory route, or at an absolute path. */
  private async localFile(link: string) {
    const routed = link.startsWith("/projects/")
      ? resolve(getProjectsRoot(), link.slice("/projects/".length))
      : link.startsWith("/memory/")
        ? resolve(getProfileMemoryDir(), link.slice("/memory/".length))
        : link;
    const inProjects = under(getProjectsRoot(), routed);
    const found = (source: LinkedFile["source"], key = routed) => ({
      key,
      name: basename(routed),
      route: inProjects === null ? null : `/projects/${inProjects}`,
      source,
    });
    if (under(getProfileMemoryDir(), routed) !== null) return found({ refused: "memory" });
    if (inProjects === null) return found({ refused: "not_on_rome" });
    if (await isFolder(routed)) return found({ refused: "folder" });
    // A link in the project can give a file another name than its own.
    if (isSensitiveName(basename(routed))) return found({ refused: "sensitive" });
    const source = await this.outputs.projectFileShareSource(`projects/${inProjects}`);
    if (!source) return found({ refused: "missing" });
    if (source.refused) return found({ refused: source.refused }, source.key);
    const file = await sourceAt(source.path);
    return found("refused" in file ? file : { ...file, inProjects: true }, source.key);
  }
}

/** Whether link label `label` is a name for `file`: one with the file's own extension. */
function namesFile(label: string, file: string): boolean {
  const extension = extname(file).toLowerCase();
  return !/[/\\]/.test(label) && extension !== "" && extname(label).toLowerCase() === extension;
}

function realAssetsDir(): string {
  try {
    return realpathSync(getAssetsDir());
  } catch {
    return getAssetsDir();
  }
}

/** The stored file a link names, by its URL or by its path on the instance, else null. */
function assetUrlOf(link: string): string | null {
  if (isAssetFile(link)) return link;
  // A record names the file it read, links resolved.
  const name = under(getAssetsDir(), link) ?? under(realAssetsDir(), link);
  const url = name === null ? null : `/api/assets/${name}`;
  return url && isAssetFile(url) ? url : null;
}

/** `path` relative to `root`, with `/` between its parts, or null when it is not inside. */
function under(root: string, path: string): string | null {
  const rel = relative(root, path);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`)) return null;
  return rel.split(sep).join("/");
}

async function isFolder(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** The file at `path` as a copy is made of it, or why the asset store would not take it. */
async function sourceAt(path: string): Promise<LinkedFile["source"]> {
  let size: number;
  try {
    const info = await stat(path);
    if (!info.isFile()) return { refused: "missing" };
    size = info.size;
  } catch {
    return { refused: "missing" };
  }
  try {
    await resolveShowablePath(path);
  } catch {
    return { refused: "sensitive" };
  }
  return size > MAX_ASSET_BYTES ? { refused: "too_large" } : { path, size };
}

import { type FileHandle, lstat, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import type { ChatOutputDto, ChatOutputSource } from "@rome/api-types/chat-outputs";
import type { OutputShareRefusal } from "@rome/api-types/shares";
import { describeFile } from "@rome/api-types/file-kinds";
import { MAX_ASSET_BYTES, openRegularFile, resolveShowablePath } from "../../assets/store.js";
import { differsFromCopy, sha256OfFile } from "../../lib/file-hash.js";
import { createLogger } from "../../logger.js";
import {
  CHAT_MEMORY_DIR,
  getAssetsDir,
  getProfileMemoryDir,
  getProjectsRoot,
} from "../../paths.js";
import type { BackfillMessage, ChatOutputRow, ChatOutputsRepository } from "./repository.js";
import { THUMBNAIL_IMAGE_TYPES } from "../../assets/thumbnails.js";

const log = createLogger("chat-outputs");

/** The few facts of a chat the list reads. */
export interface OutputChat {
  id: string;
  /** The absolute folder of the chat's project, where a relative path written in it lies. */
  projectDir?: string | null;
}

export interface ChatOutputsDeps {
  repo: Pick<
    ChatOutputsRepository,
    | "listFor"
    | "get"
    | "backfill"
    | "markBackfilled"
    | "needingBackfill"
    | "recordingSince"
    | "subagentRoots"
    | "shownAt"
  >;
  /** A chat's stored messages, its traces included, read once to back fill its outputs. */
  messages: (id: string) => Promise<readonly BackfillMessage[]>;
  /** A chat's facts, or null when it is gone. */
  chat: (id: string) => Promise<OutputChat | null>;
  /** Folders a written file is read in: test seam. */
  roots?: { projects: string; assets: string; memory?: string; showable?: string[] };
  /** Told when a chat's earlier outputs are read back (`ChatOutputChanges`). */
  changes?: { notify: (sessionId: string) => void };
  /** The live share links of the files these share keys name, by key. */
  sharedFiles?: (keys: readonly string[]) => Promise<ReadonlyMap<string, OutputLiveLink>>;
  /**
   * How long reading a chat back waits after each failure before it tries
   * again. Once every wait is spent, the next failure gives up on the chat.
   */
  backfillRetryMs?: readonly number[];
}

/** Waits after a chat could not be read back: two more tries, then it is given up. */
const BACKFILL_RETRY_MS = [5_000, 30_000];

/** An output's file, open: read it from `handle`, which the caller closes. */
export interface OpenOutputFile {
  handle: FileHandle;
  size: number;
  /** When it was last written, from the same stat as `size`. */
  mtimeMs: number;
  /** The path that was opened, for its type. */
  path: string;
  name: string;
}

/** A file's live share link, and what tells whether the file changed since its copy. */
export interface OutputLiveLink {
  id: string;
  /** The copy's size in bytes, or null when the link does not say. */
  size: number | null;
  /** The SHA-256 of the copy's bytes, or null when the link does not say. */
  sourceHash: string | null;
  /** When the link's copy was made, or null when the link does not say. */
  copiedAt: Date | null;
}

/** An output's file as a share link copies it, and what names the file. */
export interface OutputShareSource {
  /** The real path to copy: the written file, or the shown copy. */
  path: string;
  name: string;
  /** One per file, so the file keeps one live link. */
  key: string;
}

/** A chat's outputs, and whether earlier ones are still being read back. */
export interface OutputsList {
  outputs: ChatOutputDto[];
  indexing: boolean;
}

/** An output resolved to the file on disk it stands for. */
interface Located {
  row: ChatOutputRow;
  /** The absolute local path, of the written file or the shown copy. */
  file: string;
  /** What makes two records the same file. */
  identity: string;
}

/** Whether a record was read from a message's or a reply's link, not made by a call. */
function isInferred(row: ChatOutputRow): boolean {
  return row.sourceKey.startsWith("reply:") || row.sourceKey.startsWith("link:");
}

/** What the records say of a shown copy. */
export interface ShownCopy {
  name: string;
  /** The file it was made from. */
  source: string | null;
  refused: OutputShareRefusal | null;
}

/**
 * A chat's outputs: the files its agent wrote or showed, read from the
 * records the trace left, newest first and one per file.
 * docs/domains/chats.md#outputs
 */
export class ChatOutputs {
  /** The hashes of shared files, by path, while they stay unchanged ({@link hashOf}). */
  private readonly hashes = new Map<string, { stamp: string; hash: string }>();

  constructor(private deps: ChatOutputsDeps) {}

  private recordedSince: Date | null = null;

  /**
   * When outputs began to be recorded as they happen; chats made since need no
   * reading back. Read on first use, so mounting the routes touches no table.
   */
  private get since(): Date {
    this.recordedSince ??= this.deps.repo.recordingSince();
    return this.recordedSince;
  }

  private get projectsRoot() {
    return this.deps.roots?.projects ?? getProjectsRoot();
  }

  private get memoryDir() {
    return this.deps.roots?.memory ?? getProfileMemoryDir();
  }

  private get assetsDir() {
    return this.deps.roots?.assets ?? getAssetsDir();
  }

  /** Chats waiting to be read back, in order; the first is being read. */
  private backfillQueue = new Set<string>();
  private backfilling: Promise<void> | null = null;
  /** How often each chat failed to be read back. */
  private backfillFailures = new Map<string, number>();
  /** Chats waiting to try again after a failure, and the waits themselves. */
  private retrying = new Set<string>();
  private retryWaits = new Set<Promise<void>>();

  /**
   * Chat `chatId`'s outputs, its subagents' included. `taskChats` are the
   * task chats a Concierge chat started: their outputs are listed too, each
   * tagged with the chat it came from. A chat from before outputs were
   * recorded is read back in the background, one chat at a time, and the list
   * says so with `indexing` until it is done.
   */
  async list(chatId: string, taskChats: readonly ChatOutputSource[] = []): Promise<OutputsList> {
    const { sessionIds, fromTask } = await this.sessionsOf(chatId, taskChats);
    const waiting = this.deps.repo.needingBackfill(sessionIds, this.since);
    this.scheduleBackfill(waiting);
    const rows = await this.deps.repo.listFor(sessionIds);
    const chats = new Map<string, OutputChat | null>();
    const chatOf = async (id: string) => {
      if (!chats.has(id)) chats.set(id, await this.deps.chat(id));
      return chats.get(id) ?? null;
    };
    const located: Located[] = [];
    for (const row of rows) located.push(this.locate(row, await chatOf(row.sessionId)));

    // A shown copy stands for the file it was copied from, when one record
    // names it, so a file written and then shown is one output.
    const copiedFrom = new Map<string, string>();
    for (const entry of located) {
      if (entry.row.kind === "shown" && entry.row.sourcePath) {
        copiedFrom.set(entry.row.path, entry.identity);
      }
    }
    const identityOf = (entry: Located) =>
      entry.row.kind === "shown" && !entry.row.sourcePath
        ? (copiedFrom.get(entry.row.path) ?? entry.identity)
        : entry.identity;
    const realMemory = await this.realMemoryDir();
    // Rows come newest first, so the first one per file wins. A row a call
    // recorded wins over one read from a message's link, which only stands in
    // when nothing else recorded the file: a Concierge reply passing on a task
    // chat's file leaves it the task chat's.
    const chosen = new Map<string, number>();
    for (const inferredPass of [false, true]) {
      located.forEach((entry, index) => {
        if (isInferred(entry.row) !== inferredPass) return;
        const identity = identityOf(entry);
        if (this.isChatMemory(identity, realMemory)) return;
        if (!chosen.has(identity)) chosen.set(identity, index);
      });
    }
    const newest = [...chosen.values()].sort((a, b) => a - b).map((index) => located[index]);
    // Every link a message may give the file, from each of its records.
    const aliases = new Map<string, Set<string>>();
    for (const entry of located) {
      const identity = identityOf(entry);
      let links = aliases.get(identity);
      if (!links) {
        links = new Set();
        aliases.set(identity, links);
      }
      for (const link of this.linksOf(entry)) links.add(link);
    }

    const shareKeys = newest.flatMap((entry) => {
      const key = this.shareKeyOf(entry, realMemory);
      return key ? [key] : [];
    });
    const shared = (await this.deps.sharedFiles?.(shareKeys)) ?? new Map<string, OutputLiveLink>();

    return {
      outputs: await Promise.all(
        newest.map((entry) =>
          this.toDto(
            chatId,
            entry,
            fromTask,
            [...(aliases.get(identityOf(entry)) ?? [])],
            shared,
            realMemory,
          ),
        ),
      ),
      indexing: waiting.length > 0,
    };
  }

  /**
   * Output `outputId` of chat `chatId`'s list as a share link copies it; a
   * refusal saying why it may not be shared; or null when the list has no
   * such output.
   */
  async shareSource(
    chatId: string,
    outputId: string,
    taskChats: readonly ChatOutputSource[] = [],
  ): Promise<OutputShareSource | { refused: OutputShareRefusal } | null> {
    const row = await this.deps.repo.get(outputId);
    if (!row) return null;
    const { sessionIds } = await this.sessionsOf(chatId, taskChats);
    if (!sessionIds.includes(row.sessionId)) return null;
    const entry = this.locate(row, await this.deps.chat(row.sessionId));
    const refusal = this.shareRefusalOf(entry, await this.realMemoryDir());
    if (refusal) return { refused: refusal };
    const path = await this.servable(entry);
    if (!path) return { refused: "missing" };
    // A file reached through a link into memory is memory's.
    if (row.kind === "written" && (await this.inMemory(path))) return { refused: "memory" };
    return { path, name: row.name, key: entry.identity };
  }

  /**
   * Why an output may not be shared, by its record alone: a file in memory,
   * also when a shown copy's record says a link led there, or a shown copy
   * that does not name the file it copied. `realMemory` is the memory
   * folder's real path.
   */
  private shareRefusalOf(entry: Located, realMemory: string): OutputShareRefusal | null {
    const { row } = entry;
    if (row.kind === "shown" && !row.sourcePath) return "unknown_source";
    const file = row.kind === "shown" ? resolve(row.sourcePath ?? "") : entry.file;
    if (this.memoryLink(file) !== null) return "memory";
    const real = row.kind === "shown" ? row.sourceRealPath : null;
    if (
      real &&
      (this.memoryLink(real) !== null || routeLink("/memory", realMemory, real) !== null)
    ) {
      return "memory";
    }
    return null;
  }

  /**
   * What the records of any chat say of the shown copies at asset URLs `urls`:
   * a name, the file it copied, links resolved where the record has it so, and
   * why a copy may not be shared. A URL with no record has no entry.
   */
  async shownCopies(urls: readonly string[]): Promise<Map<string, ShownCopy>> {
    const realMemory = await this.realMemoryDir();
    const copies = new Map<string, ShownCopy>();
    for (const row of await this.deps.repo.shownAt(urls)) {
      const refused = this.shareRefusalOf(this.locate(row, null), realMemory);
      const other = copies.get(row.path);
      // One record that names the file it copied settles it, and memory's stays memory's.
      if (!other || refused === "memory" || (other.refused === "unknown_source" && !refused)) {
        copies.set(row.path, {
          name: row.name,
          source: row.sourceRealPath ?? row.sourcePath,
          refused,
        });
      }
    }
    return copies;
  }

  /** The key that keeps one live link per file, or null when the output may not be shared. */
  private shareKeyOf(entry: Located, realMemory: string): string | null {
    return this.shareRefusalOf(entry, realMemory) ? null : entry.identity;
  }

  /** The memory folder's real path, or its path when it has none. */
  private realMemoryDir(): Promise<string> {
    return realpath(this.memoryDir).catch(() => this.memoryDir);
  }

  /**
   * Whether `file` is a chat's memory file, which is no output. Checked when
   * the list is read, so one recorded earlier is left out too.
   * docs/domains/chats.md#chat-memory
   */
  private isChatMemory(file: string, realMemory: string): boolean {
    return [this.memoryDir, realMemory].some(
      (dir) => routeLink("/memory/chats", join(dir, CHAT_MEMORY_DIR), file) !== null,
    );
  }

  /** Whether real path `path` is inside the memory folder, as its own real path names it. */
  async isInMemory(path: string): Promise<boolean> {
    return this.inMemory(path);
  }

  private async inMemory(path: string): Promise<boolean> {
    return routeLink("/memory", await this.realMemoryDir(), path) !== null;
  }

  /**
   * Project file `logicalPath` (`projects/<project>/<path>`, as the projects
   * browser names it) as a share link copies it. `key` names the file as an
   * output written there names it, so the two share one live link. Null when
   * the path is not in the projects folder; a refusal, with that key, when the
   * file may not be shared now.
   */
  async projectFileShareSource(
    logicalPath: string,
  ): Promise<
    | (OutputShareSource & { refused?: undefined })
    | { key: string; refused: OutputShareRefusal }
    | null
  > {
    if (!logicalPath.startsWith("projects/")) return null;
    const key = resolve(this.projectsRoot, logicalPath.slice("projects/".length));
    if (this.projectLink(key) === null) return null;
    let real: string;
    try {
      real = await realpath(key);
    } catch {
      return { key, refused: "missing" };
    }
    const refused = await this.projectCopyRefusal(real);
    if (refused) return { key, refused };
    // What the asset store will not copy, such as a credentials file, is refused here
    // too, so the menu never offers a Share that cannot succeed.
    try {
      await resolveShowablePath(real, this.deps.roots?.showable);
    } catch {
      return { key, refused: "sensitive" };
    }
    try {
      const info = await stat(real);
      if (!info.isFile()) return { key, refused: "missing" };
      if (info.size > MAX_ASSET_BYTES) return { key, refused: "too_large" };
    } catch {
      return { key, refused: "missing" };
    }
    return { path: real, name: basename(key), key };
  }

  /**
   * Why a project file read at real path `real` may not be shared: it is in
   * memory, or a link led it out of the projects folder.
   */
  async projectCopyRefusal(real: string): Promise<OutputShareRefusal | null> {
    if (await this.inMemory(real)) return "memory";
    const root = await realpath(this.projectsRoot).catch(() => this.projectsRoot);
    return routeLink("/projects", root, real) === null ? "outside_projects" : null;
  }

  /** The chat, its task chats, and the subagent sessions under each, by what they stand for. */
  private async sessionsOf(chatId: string, taskChats: readonly ChatOutputSource[]) {
    const task = new Map(taskChats.map((chat) => [chat.chatId, chat]));
    const roots = await this.deps.repo.subagentRoots([chatId, ...task.keys()]);
    const fromTask = new Map<string, ChatOutputSource>();
    const sessionIds = [chatId, ...task.keys()];
    for (const [id, chat] of task) fromTask.set(id, chat);
    for (const [sub, root] of roots) {
      sessionIds.push(sub);
      const from = task.get(root);
      if (from) fromTask.set(sub, from);
    }
    return { sessionIds, fromTask };
  }

  /** Queues chats `ids` to be read back, and starts the reader when it is idle. */
  private scheduleBackfill(ids: readonly string[]): void {
    for (const id of ids) if (!this.retrying.has(id)) this.backfillQueue.add(id);
    if (this.backfilling || this.backfillQueue.size === 0) return;
    this.backfilling = this.runBackfill().finally(() => {
      this.backfilling = null;
    });
  }

  /**
   * Reads the queued chats back one at a time, yielding to requests between
   * them. A chat that fails is tried again after a wait, and given up on
   * after its last one, so its list never says it is still finding earlier
   * files for good.
   */
  private async runBackfill(): Promise<void> {
    for (const id of this.backfillQueue) {
      await nextTick();
      try {
        this.deps.repo.backfill(id, await this.deps.messages(id), this.since);
        this.backfillFailures.delete(id);
        this.deps.changes?.notify(id);
      } catch (error) {
        this.backfillFailed(id, error);
      }
      this.backfillQueue.delete(id);
    }
  }

  private backfillFailed(id: string, error: unknown): void {
    const failures = (this.backfillFailures.get(id) ?? 0) + 1;
    const waits = this.deps.backfillRetryMs ?? BACKFILL_RETRY_MS;
    const message = error instanceof Error ? error.message : String(error);
    if (failures <= waits.length) {
      log.warn("could not read back a chat's earlier outputs; trying again", {
        sessionId: id,
        failures,
        error: message,
      });
      this.backfillFailures.set(id, failures);
      this.retryLater(id, waits[failures - 1] ?? 0);
      return;
    }
    log.warn("gave up reading back a chat's earlier outputs", {
      sessionId: id,
      failures,
      error: message,
    });
    this.backfillFailures.delete(id);
    try {
      this.deps.repo.markBackfilled(id);
    } catch (markError) {
      log.warn("could not mark a chat as read back", {
        sessionId: id,
        error: markError instanceof Error ? markError.message : String(markError),
      });
    }
    this.deps.changes?.notify(id);
  }

  private retryLater(id: string, ms: number): void {
    this.retrying.add(id);
    const wait: Promise<void> = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
    }).then(() => {
      this.retryWaits.delete(wait);
      this.retrying.delete(id);
      this.scheduleBackfill([id]);
    });
    this.retryWaits.add(wait);
  }

  /** Settles once every queued read back has run, tries again included: test seam. */
  async backfillsSettled(): Promise<void> {
    while (this.backfilling || this.retryWaits.size > 0) {
      await (this.backfilling ?? Promise.race(this.retryWaits));
    }
  }

  /**
   * Opens the file behind output `outputId` of chat `chatId`'s list, or null
   * when the list has no such output or its file cannot be served. The file
   * is opened without following a link and checked on the open descriptor,
   * so what is read is what was checked.
   */
  async open(
    chatId: string,
    outputId: string,
    taskChats: readonly ChatOutputSource[] = [],
  ): Promise<OpenOutputFile | null> {
    const row = await this.deps.repo.get(outputId);
    if (!row) return null;
    const { sessionIds } = await this.sessionsOf(chatId, taskChats);
    if (!sessionIds.includes(row.sessionId)) return null;
    const entry = this.locate(row, await this.deps.chat(row.sessionId));
    const path = await this.servable(entry);
    if (!path) return null;
    try {
      const { handle, size, mtimeMs } = await openRegularFile(path);
      return { handle, size, mtimeMs, path, name: row.name };
    } catch {
      return null;
    }
  }

  private locate(row: ChatOutputRow, chat: OutputChat | null): Located {
    if (row.kind === "shown") {
      const file = join(this.assetsDir, basename(row.path));
      return { row, file, identity: row.sourcePath ? resolve(row.sourcePath) : row.path };
    }
    // A relative path is the chat's project's, as the tool read it.
    const file = isAbsolute(row.path)
      ? resolve(row.path)
      : resolve(chat?.projectDir ?? this.projectsRoot, row.path);
    return { row, file, identity: file };
  }

  /** The real path to serve an output from, or null when it is gone or may not be served. */
  private async servable(entry: Located): Promise<string | null> {
    if (entry.row.kind === "shown") {
      try {
        // lstat: a link planted in the store is never followed.
        return (await lstat(entry.file)).isFile() ? entry.file : null;
      } catch {
        return null;
      }
    }
    try {
      const real = await resolveShowablePath(entry.file, this.deps.roots?.showable);
      return (await stat(real)).isFile() ? real : null;
    } catch {
      return null;
    }
  }

  private async exists(entry: Located): Promise<boolean> {
    try {
      return (await (entry.row.kind === "shown" ? lstat : stat)(entry.file)).isFile();
    } catch {
      return false;
    }
  }

  /** The link a chat message gives the file, in the projects folder or the asset store. */
  private link(entry: Located): string | null {
    if (entry.row.kind === "shown") return entry.row.path;
    return this.projectLink(entry.file);
  }

  /** `/projects/<path>` for a file in the projects folder, else null. */
  private projectLink(file: string): string | null {
    return routeLink("/projects", this.projectsRoot, file);
  }

  /** `/memory/<path>` for a file in the memory folder, else null. */
  private memoryLink(file: string): string | null {
    return routeLink("/memory", this.memoryDir, file);
  }

  /**
   * Every link a message may give record `entry`'s file: its project or memory
   * route or asset URL, and its absolute path; a shown copy's also the file it
   * copied.
   */
  private linksOf(entry: Located): string[] {
    const files =
      entry.row.kind === "shown"
        ? entry.row.sourcePath
          ? [resolve(entry.row.sourcePath)]
          : []
        : [entry.file];
    const links = entry.row.kind === "shown" ? [entry.row.path] : [];
    for (const file of files) {
      links.push(file);
      const route = this.projectLink(file) ?? this.memoryLink(file);
      if (route) links.push(route);
    }
    return links;
  }

  private async toDto(
    chatId: string,
    entry: Located,
    fromTask: ReadonlyMap<string, ChatOutputSource>,
    links: string[],
    shared: ReadonlyMap<string, OutputLiveLink>,
    realMemory: string,
  ): Promise<ChatOutputDto> {
    const { row } = entry;
    const missing = !(await this.exists(entry));
    const served = missing ? null : await this.servable(entry);
    const outputUrl = served
      ? `/api/chat/sessions/${encodeURIComponent(chatId)}/outputs/${encodeURIComponent(row.id)}`
      : null;
    const described = describeFile(row.path);
    // A written file reached through a link into memory is memory's, as the share route says.
    const shareKey =
      served && row.kind === "written" && (await this.inMemory(served))
        ? null
        : this.shareKeyOf(entry, realMemory);
    const link = shareKey === null ? undefined : shared.get(shareKey);
    return {
      id: row.id,
      kind: row.kind,
      name: row.name,
      path: row.path,
      link: this.link(entry),
      links,
      mimeType: row.mimeType,
      fileKind: described.kind,
      at: row.createdAt.toISOString(),
      turnId: row.turnId,
      messageId: row.messageId,
      missing,
      from: fromTask.get(row.sessionId) ?? null,
      contentUrl: outputUrl ? `${outputUrl}/content` : null,
      thumbnailUrl:
        outputUrl && THUMBNAIL_IMAGE_TYPES.has(described.mimeType)
          ? `${outputUrl}/thumbnail`
          : null,
      shareable: served !== null && shareKey !== null && !(await this.tooLargeToShare(served)),
      share: link
        ? {
            id: link.id,
            url: `/share/${link.id}`,
            // A shown copy never changes: it is new only when shown after the
            // link's copy was made, so an older one never rolls the link back.
            stale:
              (row.kind !== "shown" || (link.copiedAt !== null && row.createdAt > link.copiedAt)) &&
              (await this.changedSince(served, link)),
          }
        : null,
    };
  }

  /** Whether the file at `served` is larger than a share link's copy may be. */
  private async tooLargeToShare(served: string | null): Promise<boolean> {
    if (!served) return false;
    try {
      return (await stat(served)).size > MAX_ASSET_BYTES;
    } catch {
      return false;
    }
  }

  /**
   * Whether the file at `path` differs from a link's copy (`differsFromCopy`),
   * hashing it again only once it was written to, as the outputs list does.
   */
  changedSinceCopy(
    path: string,
    copy: { size: number | null; sourceHash: string | null },
  ): Promise<boolean> {
    return differsFromCopy(path, copy, (file, info) => this.hashOf(file, info));
  }

  /** Whether the file at `served` differs from the copy `link` opens (`differsFromCopy`). */
  private async changedSince(served: string | null, link: OutputLiveLink): Promise<boolean> {
    if (!served) return false;
    return differsFromCopy(served, link, (path, info) => this.hashOf(path, info));
  }

  /**
   * The SHA-256 of the file at `path`, kept while its inode, size and change
   * times stay the same, so a list read hashes a shared file again only once
   * it was written to.
   */
  private async hashOf(
    path: string,
    info: { ino: number; size: number; mtimeMs: number; ctimeMs: number },
  ): Promise<string> {
    const stamp = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
    const kept = this.hashes.get(path);
    if (kept?.stamp === stamp) return kept.hash;
    const hash = await sha256OfFile(path);
    this.hashes.set(path, { stamp, hash });
    if (this.hashes.size > 256) this.hashes.delete(this.hashes.keys().next().value as string);
    return hash;
  }
}

/** `<route>/<path>` for a file inside folder `root`, else null. */
function routeLink(route: string, root: string, file: string): string | null {
  const rel = relative(root, file);
  // A parent segment, not a name such as "..notes.md" that starts with dots.
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return `${route}/${rel.split(sep).join("/")}`;
}

import type { WorkingFolder } from "@rome/api-types/concierge";
import type { PickedDevice } from "@rome/api-types/device-link";
import { z } from "zod";
import type { SkillSelection } from "@/components/chat/composer/SkillCommandChip";
import type { DraftComment, ReplyTarget } from "@/components/chat/reply/reply-draft";
import type { AgentMention, PendingUpload } from "./chat-types";
import { type DraftDeviceFolder, draftDeviceFolderSchema } from "./device-folder";
import { randomUUID } from "./random-uuid";
import { type DictationStop, dictationStopReasonSchema } from "./voice-input/dictation";

// One draft per chat: what its message field holds before Send. Drafts live
// in IndexedDB, so a draft survives opening another chat and a reload. A
// chat not made yet keeps its draft under a fixed key: the New chat page
// under `NEW_CHAT_DRAFT`, and a topic chat opened from the Concierge `+`
// under `NEW_TOPIC_DRAFT`. docs/domains/chats.md#draft
//
// Reads are synchronous: `loadChatDrafts` reads every draft once as the page
// starts, and from then on this module's memory is the source, written
// through to IndexedDB. Where IndexedDB is missing, drafts last as long as
// the page.

/** The key of the New chat page's draft. */
export const NEW_CHAT_DRAFT = "new-chat";
/** The key of the draft of a topic chat not started yet. */
export const NEW_TOPIC_DRAFT = "new-topic";

/** What a New chat page draft picked: where the chat runs and which agent. */
export interface NewChatContext {
  projectPath: string;
  agentMention: AgentMention | null;
  deviceFolder?: DraftDeviceFolder | null;
}

export interface ChatDraft {
  text: string;
  /** Why listening last stopped on its own, until the next edit or send. */
  stop: DictationStop | null;
  /** Files waiting to go out. Only files within the storage limit survive a reload. */
  uploads: PendingUpload[];
  /** The message the next message replies to. */
  reply: ReplyTarget | null;
  /** Comments on text selected in the chat, sent with the next message. */
  comments: DraftComment[];
  /** The `/` skill picked. */
  skill: SkillSelection | null;
  /** The devices picked with `@`. The text names them, so without text they keep no draft. */
  devices: PickedDevice[];
  /** The New chat page's picks. */
  context: NewChatContext | null;
  /** The working folders a topic chat not started yet picked. */
  workingFolders: WorkingFolder[];
}

const EMPTY: ChatDraft = {
  text: "",
  stop: null,
  uploads: [],
  reply: null,
  comments: [],
  skill: null,
  devices: [],
  context: null,
  workingFolders: [],
};

/** Attachments IndexedDB keeps across every draft. A file past either limit stays until a reload. */
export const MAX_STORED_ATTACHMENTS = 20;
export const MAX_STORED_ATTACHMENT_BYTES = 50 * 1024 * 1024;

const DB_NAME = "rome-chat-drafts";
const DRAFTS = "drafts";
const FILES = "files";
const AUTH_EPOCH_KEY = "rome:auth-epoch";
const LEGACY_CHAT_PREFIX = "rome:chat-draft:";
const LEGACY_NEW_CHAT_KEY = "rome:new-chat-draft";
// How long the page waits for IndexedDB before it starts without saved drafts.
const LOAD_TIMEOUT_MS = 1_000;
// How long a change built on a draft's stored parts waits for them to be read.
const READY_TIMEOUT_MS = 10_000;

// A field a later release no longer reads drops alone, never the draft.
const skillSchema = z.object({
  name: z.string(),
  localName: z.string().optional(),
  description: z.string().optional(),
  iconUrl: z.string().nullable().optional(),
});
const agentMentionSchema = z.object({
  appId: z.string(),
  agentName: z.string(),
  appLabel: z.string(),
  iconUrl: z.string().nullable().optional(),
});
const contextSchema = z.object({
  projectPath: z.string(),
  agentMention: agentMentionSchema.nullable(),
  deviceFolder: draftDeviceFolderSchema.nullable().optional(),
});
const replySchema = z.object({
  messageId: z.string(),
  author: z.enum(["guardian", "agent", "automated"]),
  name: z.string().optional(),
  quote: z.string().optional(),
  preview: z.string(),
});
const commentSchema = z.object({
  id: z.string(),
  note: z.string(),
  quotes: z.array(
    z.object({
      messageId: z.string(),
      author: z.enum(["guardian", "agent", "automated"]),
      name: z.string().optional(),
      quote: z.string(),
    }),
  ),
  app: z.object({ appId: z.string(), name: z.string(), page: z.string() }).optional(),
  file: z
    .object({
      path: z.string(),
      name: z.string(),
      lines: z.object({ start: z.number(), end: z.number() }).optional(),
      code: z.boolean().optional(),
    })
    .optional(),
});
const workingFolderSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("project"), path: z.string() }),
  z.object({
    kind: z.literal("device"),
    deviceId: z.string(),
    deviceName: z.string(),
    platform: z.string().nullable(),
    path: z.string(),
  }),
]);
const stopSchema = z.object({ reason: dictationStopReasonSchema, detail: z.string().optional() });
const uploadMetaSchema = z.object({ id: z.string(), name: z.string() });
const draftRowSchema = z.object({
  key: z.string(),
  authEpoch: z.string(),
  updatedAt: z.number(),
  text: z.string().catch(""),
  stop: stopSchema.nullable().catch(null),
  uploads: z.array(uploadMetaSchema).catch([]),
  reply: replySchema.nullable().catch(null),
  comments: z.array(commentSchema).catch([]),
  skill: skillSchema.nullable().catch(null),
  devices: z.array(z.object({ id: z.string(), label: z.string() })).catch([]),
  context: contextSchema.nullable().catch(null),
  workingFolders: z.array(workingFolderSchema).catch([]),
});
type DraftRow = z.infer<typeof draftRowSchema>;
const fileRowSchema = z.object({
  id: z.string(),
  draft: z.string(),
  name: z.string(),
  type: z.string(),
  lastModified: z.number(),
  // Checked by tag, not `instanceof`: IndexedDB may hand back another realm's.
  data: z.custom<ArrayBuffer>(
    (value) => Object.prototype.toString.call(value) === "[object ArrayBuffer]",
  ),
});
type FileRow = z.infer<typeof fileRowSchema>;
// The two records the stores held before IndexedDB.
const legacyChatSchema = z.object({
  text: z.string(),
  stop: stopSchema.nullable().optional().catch(null),
  authEpoch: z.string(),
});
const legacyNewChatSchema = contextSchema.extend({
  text: z.string(),
  skill: skillSchema.nullable(),
  authEpoch: z.string().default(""),
});

export function currentAuthEpoch(): string | null {
  try {
    return localStorage.getItem(AUTH_EPOCH_KEY) ?? "";
  } catch {
    return null;
  }
}

/** Ends every tab's drafts: each drops what it holds the next time it reads or writes. */
export function invalidateChatDrafts() {
  try {
    localStorage.setItem(AUTH_EPOCH_KEY, randomUUID());
  } catch {
    // Disabled storage must not break logout.
  }
}

interface Entry {
  draft: ChatDraft;
  updatedAt: number;
}

const drafts = new Map<string, Entry>();
// The epoch the drafts in memory belong to. A logout in another tab changes
// the stored one, and the drafts here go.
let memoryEpoch = currentAuthEpoch();
// Upload id → the draft and size of each file IndexedDB holds.
const storedFiles = new Map<string, { draft: string; size: number }>();
let loading: Promise<void> | null = null;
let loaded = false;
// Counts this tab's edits to each draft, so another tab's change read
// meanwhile never replaces a newer one made here.
const edits = new Map<string, number>();
// The fields each draft was given before the first read finished, laid over
// what the read finds.
const editedBeforeLoad = new Map<string, Partial<ChatDraft>>();
// Drafts removed before the first read, which it must not bring back.
let removedBeforeLoad: Set<string> | "all" = new Set();
let db: Promise<IDBDatabase | null> | null = null;
// Writes queued and not landed yet: a reload now loses what they carry.
let pendingWrites = 0;
// IndexedDB did not open, so no draft here outlives the page.
let storeMissing = false;
// Drafts whose last write failed, as on a full store: only memory holds them.
const failedKeys = new Set<string>();
// Writes go one after another, after the first read.
let writes: Promise<unknown> = Promise.resolve();
// Tells the other tabs which drafts changed, so none keeps a stale copy.
const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(DB_NAME);
channel?.addEventListener("message", (event: MessageEvent<{ keys?: string[] | "all" }>) => {
  const keys = event.data?.keys;
  if (!keys) return;
  // This tab's edits counted as the news arrives: any later one is newer.
  const seen = new Map(
    (keys === "all" ? [...drafts.keys()] : keys).map((key) => [key, edits.get(key) ?? 0]),
  );
  writes = writes.then(() => refresh(keys, seen)).catch(() => {});
});

function same(a: unknown, b: unknown): boolean {
  return a === b || (Array.isArray(a) && Array.isArray(b) && a.length === 0 && b.length === 0);
}

function isEmpty(draft: ChatDraft): boolean {
  return (
    !draft.text &&
    !draft.stop &&
    draft.uploads.length === 0 &&
    !draft.reply &&
    draft.comments.length === 0 &&
    !draft.skill &&
    !draft.context &&
    draft.workingFolders.length === 0
  );
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error);
  });
}

function openDb(): Promise<IDBDatabase | null> {
  db ??= new Promise((resolve) => {
    try {
      if (typeof indexedDB === "undefined") return resolve(null);
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore(DRAFTS, { keyPath: "key" });
        req.result.createObjectStore(FILES, { keyPath: "id" }).createIndex("draft", "draft");
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return db;
}

/**
 * Runs `write` against IndexedDB after the writes before it. Once it lands,
 * the old records of `keys` go and the other tabs hear about `keys`. A
 * failed write costs only itself, after `onFail`.
 */
function enqueue(
  write: (db: IDBDatabase) => Promise<void>,
  keys: string[] | "all",
  onFail?: () => void,
) {
  pendingWrites += 1;
  writes = writes.then(async () => {
    try {
      const opened = await openDb();
      if (!opened) {
        storeMissing = true;
        return;
      }
      try {
        await write(opened);
      } catch {
        // A full or broken store must not break typing.
        for (const key of keys === "all" ? drafts.keys() : keys) failedKeys.add(key);
        onFail?.();
        return;
      }
      if (keys === "all") failedKeys.clear();
      else for (const key of keys) failedKeys.delete(key);
      if (keys === "all") clearLegacy();
      else for (const key of keys) clearLegacyRecord(key);
      channel?.postMessage({ keys });
    } finally {
      pendingWrites -= 1;
    }
  });
}

/** Drops the drafts in memory when a logout has happened since they were read. */
function checkEpoch(): boolean {
  const epoch = currentAuthEpoch();
  if (epoch === memoryEpoch) return true;
  drafts.clear();
  memoryEpoch = epoch;
  return false;
}

function toRow(key: string, entry: Entry, epoch: string): DraftRow {
  const { draft } = entry;
  return {
    key,
    authEpoch: epoch,
    updatedAt: entry.updatedAt,
    text: draft.text,
    stop: draft.stop,
    uploads: draft.uploads.map(({ id, file }) => ({ id, name: file.name })),
    reply: draft.reply,
    comments: draft.comments,
    skill: draft.skill,
    devices: draft.devices,
    context: draft.context,
    workingFolders: draft.workingFolders,
  };
}

/**
 * The files that may be stored, oldest first, within the limits: files other
 * drafts already hold count first, and the drafts edited longest ago give way.
 */
function fileRoom(key: string, uploads: PendingUpload[]): { keep: Set<string>; evict: string[] } {
  const others = [...storedFiles.entries()]
    .filter(([, file]) => file.draft !== key)
    .sort(
      ([, a], [, b]) =>
        (drafts.get(a.draft)?.updatedAt ?? 0) - (drafts.get(b.draft)?.updatedAt ?? 0),
    );
  let count = others.length;
  let bytes = others.reduce((sum, [, file]) => sum + file.size, 0);
  // This draft's own files kept so far.
  let ownCount = 0;
  let ownBytes = 0;
  const keep = new Set<string>();
  const evict: string[] = [];
  for (const upload of uploads) {
    const size = upload.file.size;
    // A file that cannot fit even with every other draft's gone takes nothing from them.
    if (ownCount + 1 > MAX_STORED_ATTACHMENTS || ownBytes + size > MAX_STORED_ATTACHMENT_BYTES)
      continue;
    while (count + 1 > MAX_STORED_ATTACHMENTS || bytes + size > MAX_STORED_ATTACHMENT_BYTES) {
      const [id, file] = others.shift()!;
      evict.push(id);
      count -= 1;
      bytes -= file.size;
    }
    keep.add(upload.id);
    count += 1;
    bytes += size;
    ownCount += 1;
    ownBytes += size;
  }
  return { keep, evict };
}

function persist(key: string) {
  if (!loaded) return;
  const entry = drafts.get(key);
  const epoch = memoryEpoch;
  if (!entry || epoch === null) {
    // Gone here, so its old record goes too, with or without IndexedDB.
    clearLegacyRecord(key);
    const files = [...storedFiles].filter(([, file]) => file.draft === key).map(([id]) => id);
    for (const id of files) storedFiles.delete(id);
    enqueue(
      async (opened) => {
        const tx = opened.transaction([DRAFTS, FILES], "readwrite");
        tx.objectStore(DRAFTS).delete(key);
        for (const id of files) tx.objectStore(FILES).delete(id);
        await done(tx);
      },
      [key],
    );
    return;
  }
  const row = toRow(key, entry, epoch);
  const { keep, evict } = fileRoom(key, entry.draft.uploads);
  const drop = [...storedFiles]
    .filter(([id, file]) => file.draft === key && !keep.has(id))
    .map(([id]) => id)
    .concat(evict);
  const add = entry.draft.uploads.filter(
    (upload) => keep.has(upload.id) && !storedFiles.has(upload.id),
  );
  // The drafts whose files gave way change too.
  const changed = new Set([key, ...evict.map((id) => storedFiles.get(id)?.draft ?? key)]);
  for (const id of drop) storedFiles.delete(id);
  for (const upload of add) storedFiles.set(upload.id, { draft: key, size: upload.file.size });
  enqueue(
    async (opened) => {
      const read = await Promise.all(
        add.map(async ({ id, file }): Promise<FileRow | null> => {
          try {
            const data = await file.arrayBuffer();
            return {
              id,
              draft: key,
              name: file.name,
              type: file.type,
              lastModified: file.lastModified,
              data,
            };
          } catch {
            // Unreadable, as when it changed on disk: this file stays for the
            // page only, and the rest of the draft still saves.
            if (storedFiles.get(id)?.draft === key) storedFiles.delete(id);
            return null;
          }
        }),
      );
      const files = read.filter((file): file is FileRow => file !== null);
      const tx = opened.transaction([DRAFTS, FILES], "readwrite");
      tx.objectStore(DRAFTS).put(row);
      for (const id of drop) tx.objectStore(FILES).delete(id);
      await done(tx);
      // The files go on their own, so a full store costs them and not the text.
      // A file removed while it was read is not put back.
      const kept = files.filter((file) => storedFiles.has(file.id));
      if (kept.length === 0) return;
      try {
        const fileTx = opened.transaction(FILES, "readwrite");
        for (const file of kept) fileTx.objectStore(FILES).put(file);
        await done(fileTx);
      } catch {
        for (const { id } of kept) if (storedFiles.get(id)?.draft === key) storedFiles.delete(id);
      }
    },
    [...changed],
    // Files that did not land are written again by the next save.
    () => {
      for (const { id } of add) if (storedFiles.get(id)?.draft === key) storedFiles.delete(id);
    },
  );
}

/**
 * Whether a reload would lose part of a draft: a write has not landed yet,
 * IndexedDB did not open or has not been read yet, the draft's last write
 * failed, or it holds a file past the storage limits.
 */
export function holdsUnsavedDrafts(): boolean {
  if (pendingWrites > 0) return true;
  for (const [key, { draft }] of drafts) {
    const onlyInMemory = storeMissing || !loaded || failedKeys.has(key);
    if (onlyInMemory && !isEmpty(draft)) return true;
    if (draft.uploads.some((upload) => !storedFiles.has(upload.id))) return true;
  }
  return false;
}

/**
 * Empties each part of the draft for `key` that still holds what it held in
 * `seen`, so a part changed since stays. Answers the parts it took out.
 */
export function clearUnchangedChatDraft(key: string, seen: ChatDraft): Partial<ChatDraft> {
  const current = loadChatDraft(key);
  const taken: Partial<ChatDraft> = {};
  if (!current) return taken;
  const patch: Partial<ChatDraft> = {};
  for (const field of Object.keys(EMPTY) as (keyof ChatDraft)[]) {
    if (current[field] !== seen[field]) continue;
    Object.assign(taken, { [field]: current[field] });
    Object.assign(patch, { [field]: EMPTY[field] });
  }
  saveChatDraft(key, patch, memoryEpoch);
  return taken;
}

/** The draft kept for `key`, or null. */
export function loadChatDraft(key: string): ChatDraft | null {
  checkEpoch();
  return drafts.get(key)?.draft ?? null;
}

/**
 * Changes the fields of `patch` in the draft for `key`, and removes the
 * draft when nothing is left in it. A tab that was open across a logout
 * passes the epoch it loaded under, and saves nothing.
 */
export function saveChatDraft(key: string, patch: Partial<ChatDraft>, authEpoch: string | null) {
  checkEpoch();
  if (authEpoch === null || authEpoch !== memoryEpoch) return;
  const current = drafts.get(key)?.draft ?? EMPTY;
  // A field set to what it holds, such as an empty list a composer saves as it
  // mounts, is no edit.
  const changed = (Object.keys(patch) as (keyof ChatDraft)[]).filter(
    (field) => patch[field] !== undefined && !same(patch[field], current[field]),
  );
  if (changed.length === 0) return;
  edits.set(key, (edits.get(key) ?? 0) + 1);
  if (!loaded)
    editedBeforeLoad.set(key, {
      ...editedBeforeLoad.get(key),
      ...Object.fromEntries(changed.map((field) => [field, patch[field]])),
    });
  const next = { ...current };
  for (const field of Object.keys(patch) as (keyof ChatDraft)[]) {
    if (patch[field] !== undefined) Object.assign(next, { [field]: patch[field] });
  }
  if (isEmpty(next)) {
    if (!drafts.delete(key)) return;
  } else {
    drafts.set(key, { draft: next, updatedAt: Date.now() });
  }
  persist(key);
}

/** What one send took from a draft. */
export interface SentDraft {
  text?: string;
  uploads?: PendingUpload[];
  reply?: ReplyTarget | null;
  comments?: DraftComment[];
  skill?: SkillSelection | null;
  devices?: PickedDevice[];
}

/**
 * After a send the server accepted: removes from the draft what went out and
 * is still there, so anything added since stays.
 */
export function clearSentChatDraft(key: string, sent: SentDraft) {
  const current = loadChatDraft(key);
  if (!current) return;
  const sentIds = new Set(sent.uploads?.map((upload) => upload.id));
  saveChatDraft(
    key,
    {
      text: sent.text !== undefined && current.text === sent.text ? "" : current.text,
      uploads: sentIds.size
        ? current.uploads.filter((upload) => !sentIds.has(upload.id))
        : current.uploads,
      reply: sent.reply && current.reply?.messageId === sent.reply.messageId ? null : current.reply,
      comments: current.comments.filter(
        (comment) => !sent.comments?.some((gone) => gone.id === comment.id),
      ),
      skill: sent.skill && current.skill?.name === sent.skill.name ? null : current.skill,
    },
    memoryEpoch,
  );
}

/**
 * After a send that failed: puts back each part of it the draft has no newer
 * value for, unless a logout came in between. A saved reason stays.
 */
export function restoreUnsentChatDraft(key: string, sent: SentDraft, authEpoch: string | null) {
  const current = loadChatDraft(key) ?? EMPTY;
  saveChatDraft(
    key,
    {
      text: current.text || (sent.text ?? ""),
      uploads: current.uploads.length ? current.uploads : (sent.uploads ?? []),
      reply: current.reply ?? sent.reply ?? null,
      // Ahead of any added since, as the open chat puts them back.
      comments: [
        ...(sent.comments ?? []),
        ...current.comments.filter(
          (comment) => !sent.comments?.some((back) => back.id === comment.id),
        ),
      ],
      skill: current.skill ?? sent.skill ?? null,
      devices: current.devices.length ? current.devices : (sent.devices ?? []),
    },
    authEpoch,
  );
}

export function clearChatDraft(key: string) {
  // A clear is an edit too: a change read from another tab meanwhile is older.
  edits.set(key, (edits.get(key) ?? 0) + 1);
  if (!loaded && removedBeforeLoad !== "all") removedBeforeLoad.add(key);
  if (drafts.delete(key) || [...storedFiles.values()].some((file) => file.draft === key)) {
    persist(key);
    return;
  }
  // Not read yet, or kept by another tab: IndexedDB may still hold it.
  enqueue(
    async (opened) => {
      const tx = opened.transaction(DRAFTS, "readwrite");
      tx.objectStore(DRAFTS).delete(key);
      await done(tx);
    },
    [key],
  );
}

/** Removes the record the old stores kept for one draft, now that IndexedDB has it. */
function clearLegacyRecord(key: string) {
  try {
    localStorage.removeItem(LEGACY_CHAT_PREFIX + key);
    if (key === NEW_CHAT_DRAFT) sessionStorage.removeItem(LEGACY_NEW_CHAT_KEY);
  } catch {
    // Disabled storage holds nothing to remove.
  }
}

function clearLegacy() {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(LEGACY_CHAT_PREFIX)) localStorage.removeItem(key);
    }
    sessionStorage.removeItem(LEGACY_NEW_CHAT_KEY);
  } catch {
    // Disabled storage must not break logout.
  }
}

/** Removes every draft, as logging out does. */
export function clearAllChatDrafts() {
  if (!loaded) removedBeforeLoad = "all";
  drafts.clear();
  storedFiles.clear();
  memoryEpoch = currentAuthEpoch();
  clearLegacy();
  enqueue(async (opened) => {
    const tx = opened.transaction([DRAFTS, FILES], "readwrite");
    tx.objectStore(DRAFTS).clear();
    tx.objectStore(FILES).clear();
    await done(tx);
  }, "all");
}

function parseJson(raw: string | null): unknown {
  try {
    return JSON.parse(raw ?? "null");
  } catch {
    return null;
  }
}

/** The drafts kept in local and session storage before IndexedDB, for this epoch. */
function readLegacy(epoch: string): Map<string, ChatDraft> {
  const found = new Map<string, ChatDraft>();
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(LEGACY_CHAT_PREFIX)) continue;
      const record = legacyChatSchema.safeParse(parseJson(localStorage.getItem(key)));
      if (!record.success || record.data.authEpoch !== epoch) continue;
      found.set(key.slice(LEGACY_CHAT_PREFIX.length), {
        ...EMPTY,
        text: record.data.text,
        stop: record.data.stop ?? null,
      });
    }
    const newChat = legacyNewChatSchema.safeParse(
      parseJson(sessionStorage.getItem(LEGACY_NEW_CHAT_KEY)),
    );
    if (newChat.success && newChat.data.authEpoch === epoch) {
      const { text, skill, projectPath, agentMention, deviceFolder } = newChat.data;
      found.set(NEW_CHAT_DRAFT, {
        ...EMPTY,
        text,
        skill,
        context: { projectPath, agentMention, deviceFolder: deviceFolder ?? null },
      });
    }
  } catch {
    // Disabled storage holds nothing to move.
  }
  return found;
}

function parseFiles(raws: unknown[]): Map<string, FileRow> {
  const files = new Map<string, FileRow>();
  for (const raw of raws) {
    const file = fileRowSchema.safeParse(raw);
    if (file.success) files.set(file.data.id, file.data);
  }
  return files;
}

/**
 * The draft a stored row holds, with the files it names that IndexedDB has:
 * one of `reuse`, already in memory, or else one of `files`, which it takes
 * out of `files`. Null when the row is unreadable, from before a logout, or
 * empty once its files gave way to newer drafts'.
 */
function rowEntry(
  raw: unknown,
  files: Map<string, FileRow>,
  epoch: string,
  reuse = new Map<string, PendingUpload>(),
): Entry | null {
  const row = draftRowSchema.safeParse(raw);
  if (!row.success || row.data.authEpoch !== epoch) return null;
  const uploads: PendingUpload[] = [];
  for (const { id } of row.data.uploads) {
    const known = reuse.get(id);
    if (known) {
      uploads.push(known);
      storedFiles.set(id, { draft: row.data.key, size: known.file.size });
      continue;
    }
    const file = files.get(id);
    if (!file || file.draft !== row.data.key) continue;
    uploads.push({
      id,
      file: new File([file.data], file.name, { type: file.type, lastModified: file.lastModified }),
    });
    storedFiles.set(id, { draft: row.data.key, size: file.data.byteLength });
    files.delete(id);
  }
  const { key: _key, updatedAt, authEpoch: _epoch, uploads: _uploads, ...fields } = row.data;
  const draft = { ...EMPTY, ...fields, uploads };
  return isEmpty(draft) ? null : { draft, updatedAt };
}

async function readStored(opened: IDBDatabase, epoch: string): Promise<Map<string, Entry>> {
  const tx = opened.transaction([DRAFTS, FILES], "readwrite");
  const [rows, fileRows] = await Promise.all([
    request(tx.objectStore(DRAFTS).getAll()),
    request(tx.objectStore(FILES).getAll()),
  ]);
  const files = parseFiles(fileRows);
  const found = new Map<string, Entry>();
  for (const raw of rows) {
    const key = (raw as { key: string }).key;
    const entry = rowEntry(raw, files, epoch);
    if (entry) found.set(key, entry);
    else tx.objectStore(DRAFTS).delete(key);
  }
  // Files no draft names any more.
  for (const id of files.keys()) tx.objectStore(FILES).delete(id);
  await done(tx);
  return found;
}

/** Reads the drafts another tab changed, so this tab neither shows nor writes back a stale one. */
async function refresh(keys: string[] | "all", editsBefore: Map<string, number>) {
  if (!loaded || !checkEpoch() || memoryEpoch === null) return;
  const epoch = memoryEpoch;
  const changed = keys === "all" ? [...drafts.keys()] : keys;
  const opened = await openDb();
  if (!opened) return;
  const tx = opened.transaction([DRAFTS, FILES], "readonly");
  const read = await Promise.all(
    changed.map(async (key) => {
      const [row, ids] = await Promise.all([
        request(tx.objectStore(DRAFTS).get(key)),
        request(tx.objectStore(FILES).index("draft").getAllKeys(key)),
      ]);
      // Only the bytes of files this tab does not hold yet are read.
      const held = new Map(drafts.get(key)?.draft.uploads.map((upload) => [upload.id, upload]));
      const reuse = new Map<string, PendingUpload>();
      const missing: IDBValidKey[] = [];
      for (const id of ids) {
        const upload = held.get(String(id));
        if (upload) reuse.set(upload.id, upload);
        else missing.push(id);
      }
      const fileRows = await Promise.all(
        missing.map((id) => request(tx.objectStore(FILES).get(id))),
      );
      return { key, row, reuse, fileRows };
    }),
  );
  // A logout while it read: what it read is the old account's.
  if (!checkEpoch() || memoryEpoch !== epoch) return;
  for (const { key, row, reuse, fileRows } of read) {
    // Edited here meanwhile: this tab's write is newer and still to land.
    if ((edits.get(key) ?? 0) !== editsBefore.get(key)) continue;
    for (const [id, file] of storedFiles) if (file.draft === key) storedFiles.delete(id);
    const entry = row ? rowEntry(row, parseFiles(fileRows), epoch, reuse) : null;
    if (entry) drafts.set(key, entry);
    else drafts.delete(key);
  }
}

/**
 * Reads every draft into memory. The page starts after it, so a composer
 * opens with its draft. Waits a second at most: the page then starts
 * without the drafts, the read goes on, and a chat opened after it finishes
 * shows its draft. Edits made meanwhile win over what it reads.
 */
export function loadChatDrafts(): Promise<void> {
  loading ??= (async () => {
    const epoch = currentAuthEpoch();
    memoryEpoch = epoch;
    if (epoch === null) {
      loaded = true;
      return;
    }
    const opened = await openDb();
    let stored = new Map<string, Entry>();
    if (opened && removedBeforeLoad !== "all") {
      try {
        stored = await readStored(opened, epoch);
      } catch {
        // An unreadable store starts empty.
      }
    }
    // A logout while the store was read: what it read is the old account's.
    if (currentAuthEpoch() !== epoch) {
      stored = new Map();
      removedBeforeLoad = "all";
      checkEpoch();
    }
    // A draft written while the store was read is newer than the stored one.
    const early = [...drafts.keys()];
    const removed = removedBeforeLoad === "all" ? null : removedBeforeLoad;
    const legacy = removed ? readLegacy(epoch) : new Map<string, ChatDraft>();
    for (const [key, entry] of stored) {
      if (removed?.has(key)) continue;
      const edited = editedBeforeLoad.get(key);
      // Fields edited while the read ran win, even ones emptied; the rest
      // come from the read.
      const draft = edited ? { ...entry.draft, ...edited } : entry.draft;
      if (isEmpty(draft)) drafts.delete(key);
      else drafts.set(key, edited ? { draft, updatedAt: Date.now() } : entry);
    }
    const editedKeys = [...editedBeforeLoad.keys()];
    editedBeforeLoad.clear();
    for (const [key, draft] of legacy) {
      if (!drafts.has(key) && !removed?.has(key)) drafts.set(key, { draft, updatedAt: Date.now() });
    }
    loaded = true;
    removedBeforeLoad = new Set();
    // Each old record goes once IndexedDB holds its draft. Without IndexedDB
    // they stay, and still last a reload.
    for (const key of new Set([...early, ...editedKeys, ...legacy.keys(), ...(removed ?? [])]))
      persist(key);
  })();
  return Promise.race([
    loading,
    new Promise<void>((resolve) => setTimeout(resolve, LOAD_TIMEOUT_MS)),
  ]);
}

/**
 * Whether every draft has been read, waiting for the read to finish, unlike
 * {@link loadChatDrafts}, which stops waiting after a second while the read
 * goes on. A change built on what a draft holds, such as adding a comment
 * after its others, waits for this, so it never stands in for parts not read
 * yet. False when the read is still going after ten seconds.
 */
export async function chatDraftsRead(): Promise<boolean> {
  void loadChatDrafts();
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    loading,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, READY_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timer);
  return loaded;
}

/** Waits for the writes started so far. */
export async function settleChatDraftWritesForTests() {
  await writes;
}

/** Forgets the drafts in memory and the open database, as a new page would start. */
export function forgetChatDraftsForTests() {
  void db?.then((opened) => opened?.close());
  db = null;
  drafts.clear();
  storedFiles.clear();
  storeMissing = false;
  failedKeys.clear();
  loading = null;
  loaded = false;
}

/** Reads the drafts again, waiting for the whole read, as a reload would. */
export async function reloadChatDraftsForTests(whileReading?: () => void) {
  await writes;
  forgetChatDraftsForTests();
  void loadChatDrafts();
  whileReading?.();
  await loading;
  await writes;
}

/** Starts the next test with no drafts and no database. */
export async function resetChatDraftsForTests() {
  // A database that never answered must not hold up the next test.
  const settled = <T>(promise: Promise<T>) =>
    Promise.race([promise, new Promise<null>((resolve) => setTimeout(() => resolve(null), 100))]);
  await settled(writes);
  const opened = db ? await settled(db) : null;
  opened?.close();
  forgetChatDraftsForTests();
  writes = Promise.resolve();
  pendingWrites = 0;
  loaded = typeof indexedDB === "undefined";
  memoryEpoch = currentAuthEpoch();
  if (typeof indexedDB !== "undefined" && typeof indexedDB.deleteDatabase === "function") {
    await settled(
      new Promise<void>((resolve) => {
        const req = indexedDB.deleteDatabase(DB_NAME);
        req.onsuccess = req.onerror = req.onblocked = () => resolve();
      }),
    );
  }
}

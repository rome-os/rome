// Wire types of a chat's outputs: the files its agent wrote or showed. The
// server is packages/core/src/chats/outputs and the clients are packages/web
// and the iOS app. Fields are only ever added. docs/domains/chats.md#outputs

import type { FileKind } from "./file-kinds.js";

/** How the agent produced a file: wrote it with a tool, or showed it in the chat. */
export const CHAT_OUTPUT_KINDS = ["written", "shown"] as const;
export type ChatOutputKind = (typeof CHAT_OUTPUT_KINDS)[number];

/**
 * An event on the chat's `chat.session:<chatId>` topic: the chat's outputs
 * may have changed, so a client showing them reads the list again. A
 * Concierge chat gets it for its task chats' outputs too.
 */
export const CHAT_OUTPUTS_CHANGED_EVENT = "outputs_changed";

/** The payload of {@link CHAT_OUTPUTS_CHANGED_EVENT}. */
export interface ChatOutputsChangedEvent {
  chatId: string;
}

/** The task chat an output of a Concierge chat came from. */
export interface ChatOutputSource {
  chatId: string;
  name: string;
}

/** One file, at the latest time the agent wrote or showed it. */
export interface ChatOutputDto {
  /** Stable while the file's latest record stays the latest. Names it in the content route. */
  id: string;
  kind: ChatOutputKind;
  /** The file's name, for display. */
  name: string;
  /** The path written, as the tool named it, or a shown copy's asset URL. */
  path: string;
  /**
   * The link a chat message gives the same file, so a client can tell a
   * message's link is this output: `/projects/<project>/<path>` for a file in
   * the projects folder, `/api/assets/<name>` for a shown copy, else null.
   */
  link: string | null;
  /**
   * Every link a chat message may give the same file, from each time it was
   * written or shown: `link` and the earlier ones, and its absolute path. A
   * message's link that is any of them is this output. Absent from servers
   * that only give `link`.
   */
  links?: string[];
  /** Null when the extension says nothing. */
  mimeType: string | null;
  /**
   * What the file previews as, by its path's extension (`describeFile`).
   * Absent from servers that only give `mimeType`; a client reads the kind
   * from `mimeType` then (`fileKindOfMimeType`).
   */
  fileKind?: FileKind;
  /** When it was written or shown, ISO 8601. */
  at: string;
  turnId: string | null;
  messageId: string | null;
  /** The written file is gone from where it was written, or the shown copy is. */
  missing: boolean;
  /** Set on a Concierge chat's list for an output of one of its task chats. */
  from: ChatOutputSource | null;
  /** `GET` it for the file's bytes. Null while the file cannot be served. */
  contentUrl: string | null;
  /**
   * `GET` it with `w` added to its query, one of `IMAGE_THUMBNAIL_WIDTHS`
   * (`@rome/api-types/image-thumbnails`) for a small WebP of a picture; an
   * output's row asks for 160 or 320. Set only for a picture the instance can
   * shrink (JPEG, PNG, WebP, and a GIF's first frame) that can be served;
   * null otherwise. Absent from servers that make no thumbnails. It may carry
   * a query of its own, so a client adds `w` to it rather than after it.
   */
  thumbnailUrl?: string | null;
  /**
   * Its file may get a share link (`POST …/outputs/:id/share`): it can be
   * served and is not in memory, and a shown copy names the file it copied.
   * Absent from servers that share no files.
   */
  shareable?: boolean;
  /**
   * Its file's live share link, or null when it has none. Absent from
   * servers that share no files.
   */
  share?: ChatOutputShareLink | null;
}

/** The live share link of an output's file. docs/domains/chats.md#share-link */
export interface ChatOutputShareLink {
  /** The link's id, which `DELETE /api/chat/shares/:id` revokes. */
  id: string;
  /** `/share/<token>`, on the instance. */
  url: string;
  /**
   * The file's bytes differ from the copy the link opens, by its SHA-256, so
   * updating the link would show something new. False while the file is gone.
   */
  stale: boolean;
}

/** `GET /api/chat/sessions/:id/outputs`, newest first. */
export interface ChatOutputsResponse {
  outputs: ChatOutputDto[];
  /**
   * Outputs from before Rome recorded them are still being read back, so the
   * list may grow. Absent from servers that read back while listing.
   */
  indexing?: boolean;
  /**
   * The server sends {@link CHAT_OUTPUTS_CHANGED_EVENT} whenever the list may
   * have changed, so a client need not read it again on a timer. Absent from
   * servers that do not, where a client reads it again while `indexing`.
   */
  pushesChanges?: boolean;
}

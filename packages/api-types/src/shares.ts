// Wire types of share links: turns of a chat, or one of its outputs or project files, which
// anyone with the link opens at `/share/<token>` without signing in. The
// server is packages/core (api/routes/share.ts, webchat.ts, chat-outputs.ts)
// and the clients are packages/web and the apps. Fields are only ever added.
// docs/domains/chats.md#share-link

import type { ChatOutputShareLink } from "./chat-outputs.js";
import type { FileKind } from "./file-kinds.js";

/** What a link opens: turns of a chat, or one file from its outputs. */
export type ShareLinkKind = "chat" | "file";

/** One live link, as `GET /chat/sessions/:id/shares` and `GET /chat/shares` list it. */
export interface ShareLinkSummary {
  id: string;
  /** The chat link's title, or the shared file's name. */
  title: string;
  /** `/share/<token>`, on the instance. */
  url: string;
  createdAt: string;
  /**
   * Absent from servers that share chats only. A client skips a kind it does
   * not know.
   */
  kind?: ShareLinkKind;
  /**
   * What the link opens, on the instance: a chat link's page, or a file
   * link's file, which the page also shows. Absent where `kind` is.
   */
  previewUrl?: string;
}

/** The file a file link opens, as `GET /api/share/:token` describes it. */
export interface SharedFile {
  name: string;
  mimeType: string;
  fileKind: FileKind;
  size: number;
  /** When the copy the link opens was made, ISO 8601. */
  copiedAt: string;
}

/** `GET /api/share/:token` for a file link. */
export interface SharedFilePayload {
  id: string;
  kind: "file";
  title: string;
  file: SharedFile;
  /** `GET` it for the copy's bytes; add `download=1` to its query to save it. */
  contentUrl: string;
}

/**
 * Why an output or a project file cannot be shared: its file is in memory, it
 * is a shown copy that does not name the file it copied, its file is gone or
 * may not be served, it is larger than the asset store takes, its chat is on
 * a connection, which is read only on the dashboard, a project file's links
 * lead out of the projects folder, or a project file looks sensitive, such as
 * a credentials file, which the asset store never copies.
 */
export type OutputShareRefusal =
  | "memory"
  | "unknown_source"
  | "missing"
  | "too_large"
  | "on_connection"
  | "outside_projects"
  | "sensitive";

/**
 * `POST /chat/sessions/:id/outputs/:outputId/share`. A file has one live link:
 * sharing it again answers 409 with that link, unless `update` asks to give
 * the link a copy of the file as it is now.
 */
export interface OutputShareRequest {
  update?: boolean;
}

/** The answer of `POST …/outputs/:outputId/share`: 201 for a new link, 200 for an updated one. */
export interface OutputShareResult {
  id: string;
  url: string;
  title: string;
  updated: boolean;
}

/** The 409 answer: the file's live link, which `update: true` updates. */
export interface OutputShareConflict {
  error: string;
  link: { id: string; url: string };
}

/**
 * `POST /chat/sessions/:id/files/share`: a link to one project file, made from
 * the chat whose Projects panel shows it, as an output's is. `path` is the
 * file as the projects browser names it, `projects/<project>/<path>`. It
 * answers as `POST …/outputs/:outputId/share` does.
 */
export interface ProjectFileShareRequest extends OutputShareRequest {
  path: string;
}

/** `GET /chat/sessions/:id/files/share?path=`: what a project file's menu offers. */
export interface ProjectFileShareState {
  /** It may get a link now. */
  shareable: boolean;
  /** Why not, when it may not. */
  reason: OutputShareRefusal | null;
  /** Its live link, from any chat, or null. */
  share: ChatOutputShareLink | null;
}

/** Why a file a shared message links cannot go with the link. */
export type ChatShareFileRefusal =
  | OutputShareRefusal
  /** The link opens a folder. */
  | "folder"
  /** The path is not in a folder Rome shares from, such as a file on a computer. */
  | "not_on_rome";

/** One file the picked turns' messages link or show, as share mode lists it. */
export interface ChatShareFile {
  /** Names the file in `POST /chat/sessions/:id/share`'s `files`. */
  id: string;
  name: string;
  /**
   * The path the messages link it by, as `fileOfChatLink` reads it, which tells
   * files of one name apart. Absent from servers before it was added.
   */
  link?: string;
  fileKind: FileKind;
  /** In bytes; null for a file that cannot go with the link. */
  size: number | null;
  /** Why it cannot go with the link, or null when it can. */
  reason: ChatShareFileRefusal | null;
}

/** `POST /chat/sessions/:id/share/files`: the files of turns `turnIds`. It changes nothing. */
export interface ChatShareFilesRequest {
  turnIds: string[];
}

export interface ChatShareFilesResponse {
  files: ChatShareFile[];
}

/**
 * The 422 answer of `POST /chat/sessions/:id/share` when a file it asked for
 * cannot go with the link any more. No link is made.
 */
export interface ChatShareFileError {
  error: string;
  reason: ChatShareFileRefusal;
  /** The file's name, or null when the messages no longer link it. */
  name: string | null;
}

/** A file a chat link carries: a copy made when the link was. */
export interface SharedChatFile extends SharedFile {
  /** Its last segment in `/share/<token>/files/<id>`, the page that shows it. */
  id: string;
  /** Every path the messages link it by, as `fileOfChatLink` reads them. */
  links: string[];
  /** `GET` it for the copy's bytes; add `download=1` to save it, `w` for a picture's thumbnail. */
  contentUrl: string;
}

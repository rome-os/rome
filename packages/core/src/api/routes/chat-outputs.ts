import { Readable } from "node:stream";
import type { ChatOutputSource, ChatOutputsResponse } from "@rome/api-types/chat-outputs";
import { IMAGE_THUMBNAIL_WIDTHS, imageThumbnailWidthOf } from "@rome/api-types/image-thumbnails";
import { Hono } from "hono";
import type { ChatOutputChanges } from "../../chats/outputs/changes.js";
import { ChatOutputs } from "../../chats/outputs/chat-outputs.js";
import { ChatOutputsRepository } from "../../chats/outputs/repository.js";
import {
  fileIdentity,
  type ImageThumbnails,
  imageThumbnails,
  THUMBNAIL_IMAGE_TYPES,
} from "../../assets/thumbnails.js";
import { describeFile, parseRangeHeader } from "../../lib/file-browser-server.js";
import { resolveWebchatProjectPath } from "../../webchat/projects.js";
import { ownerOf } from "../../webchat/owner.js";
import { isConciergeChat } from "../../webchat/privacy.js";
import type { ApiDeps } from "../deps.js";

type ChatOutputsApiDeps = Pick<ApiDeps, "db" | "concierge" | "webchatRepo">;

export interface ChatOutputsRouteOptions {
  /** Tells clients when a chat's outputs change; without it, lists say they do not. */
  changes?: ChatOutputChanges;
  /** The instance's thumbnail maker, shared with every route that serves one. */
  thumbnails?: ImageThumbnails;
  /** How long reading a chat back waits after each failure: test seam. */
  backfillRetryMs?: readonly number[];
}

// Only these open in the browser. Same-origin with the dashboard, so html,
// xml, js and anything unknown download instead of running.
const INLINE_KINDS = new Set(["image", "video", "audio", "pdf"]);
const CSP = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'";

/** The absolute folder of a chat's project, or null when it names none Rome can place. */
function projectDirOf(projectPath: string | null | undefined): string | null {
  if (!projectPath) return null;
  try {
    return resolveWebchatProjectPath(projectPath);
  } catch {
    return null;
  }
}

/**
 * The one byte range a `Range` header asks of a file `size` bytes long; null
 * for the whole file, as for a header that is malformed or names several
 * ranges (RFC 9110 lets a server ignore those); "unsatisfiable" for a single
 * range that starts past the end.
 */
export function rangeOf(
  header: string | undefined,
  size: number,
): { start: number; end: number } | "unsatisfiable" | null {
  if (!header || size === 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;
  if (match[1] && match[2] && Number(match[2]) < Number(match[1])) return null;
  return parseRangeHeader(header.trim(), size) ?? "unsatisfiable";
}

/**
 * A chat's outputs, the files its agent wrote or showed, and each one's bytes.
 * Mount behind the webchat routes' chat gate, which answers for
 * `/chat/sessions/:id/*`.
 * docs/domains/chats.md#outputs
 */
export function chatOutputsRoutes(
  deps: ChatOutputsApiDeps,
  options: ChatOutputsRouteOptions = {},
): Hono {
  const app = new Hono();
  const thumbnails = options.thumbnails ?? imageThumbnails;
  const outputs = new ChatOutputs({
    repo: new ChatOutputsRepository(deps.db),
    chat: async (id) => {
      const chat = await deps.webchatRepo.getSession(id);
      return chat ? { id: chat.id, projectDir: projectDirOf(chat.projectPath) } : null;
    },
    messages: (id) => deps.webchatRepo.getMessages(id),
    changes: options.changes,
    backfillRetryMs: options.backfillRetryMs,
  });

  /** The chat, and the task chats it started when it is a Concierge chat; null when it is gone. */
  const chatOf = async (chatId: string): Promise<{ taskChats: ChatOutputSource[] } | null> => {
    const chat = await deps.webchatRepo.getSession(chatId);
    if (!chat) return null;
    const tasks = isConciergeChat(chat) ? deps.concierge?.deps.tasks.repo : undefined;
    return { taskChats: (await tasks?.taskChatsStartedBy(chat.id, ownerOf(chat))) ?? [] };
  };

  app.get("/chat/sessions/:id/outputs", async (c) => {
    const chatId = c.req.param("id");
    const chat = await chatOf(chatId);
    if (!chat) return c.json({ error: "Session not found" }, 404);
    const { outputs: list, indexing } = await outputs.list(chatId, chat.taskChats);
    return c.json({
      outputs: list,
      indexing,
      ...(options.changes ? { pushesChanges: true } : {}),
    } satisfies ChatOutputsResponse);
  });

  // A picture's small WebP, made once and kept (`ImageThumbnails`). Anything
  // that cannot be one answers 404, so a client shows the file's icon and
  // never falls back to the whole picture.
  app.get("/chat/sessions/:id/outputs/:outputId/thumbnail", async (c) => {
    const chatId = c.req.param("id");
    const notFound = () => c.json({ error: "Not found" }, 404);
    const width = imageThumbnailWidthOf(c.req.query("w"));
    if (width === null) {
      return c.json({ error: `w must be one of ${IMAGE_THUMBNAIL_WIDTHS.join(", ")}` }, 400);
    }
    const chat = await chatOf(chatId);
    if (!chat) return notFound();
    const file = await outputs.open(chatId, c.req.param("outputId"), chat.taskChats);
    if (!file) return notFound();
    try {
      const { mimeType } = describeFile(file.path);
      if (!THUMBNAIL_IMAGE_TYPES.has(mimeType)) return notFound();
      const info = await file.handle.stat();
      const source = {
        identity: fileIdentity({ path: file.path, mtimeMs: info.mtimeMs, size: info.size }),
        size: info.size,
        mimeType,
        // The descriptor that was checked, never the path opened again.
        read: () => file.handle.readFile(),
      };
      const etag = `"${thumbnails.keyOf(source, width)}"`;
      const headers = {
        "Cache-Control": "private, no-cache",
        ETag: etag,
        "X-Content-Type-Options": "nosniff",
      };
      const validators = (c.req.header("If-None-Match") ?? "").split(",").map((tag) => tag.trim());
      if (validators.some((tag) => tag === "*" || tag.replace(/^W\//, "") === etag)) {
        return new Response(null, { status: 304, headers });
      }
      const bytes = await thumbnails.bytes(source, width);
      if (!bytes) return notFound();
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: {
          ...headers,
          "Content-Length": String(bytes.length),
          "Content-Security-Policy": `${CSP}; sandbox`,
          "Content-Type": "image/webp",
        },
      });
    } finally {
      await file.handle.close();
    }
  });

  app.get("/chat/sessions/:id/outputs/:outputId/content", async (c) => {
    const chatId = c.req.param("id");
    const notFound = () => c.json({ error: "Not found" }, 404);
    const chat = await chatOf(chatId);
    if (!chat) return notFound();
    const file = await outputs.open(chatId, c.req.param("outputId"), chat.taskChats);
    if (!file) return notFound();
    const described = describeFile(file.path);
    const inline = INLINE_KINDS.has(described.kind);
    const headers: Record<string, string> = {
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, no-cache",
      "Content-Disposition": inline ? "inline" : "attachment",
      "Content-Type": described.mimeType,
      "X-Content-Type-Options": "nosniff",
    };
    // Any policy on a PDF blanks the browser's own viewer, which the Projects
    // page's asset route also serves it to without one.
    if (described.kind !== "pdf") headers["Content-Security-Policy"] = `${CSP}; sandbox`;
    // Files change in place: a client keeps one by its ETag and asks again
    // with it, and an unchanged file costs one stat.
    let mtimeMs: number;
    try {
      ({ mtimeMs } = await file.handle.stat());
    } catch {
      await file.handle.close();
      return notFound();
    }
    const etag = `W/"${Math.trunc(mtimeMs)}-${file.size}"`;
    headers.ETag = etag;
    const validators = (c.req.header("If-None-Match") ?? "").split(",").map((tag) => tag.trim());
    if (
      validators.some((tag) => tag === "*" || tag.replace(/^W\//, "") === etag.replace(/^W\//, ""))
    ) {
      await file.handle.close();
      return new Response(null, {
        status: 304,
        headers: { "Cache-Control": "private, no-cache", ETag: etag },
      });
    }
    // A player asks for parts of a video or audio file as it plays and seeks.
    const asked = rangeOf(c.req.header("range"), file.size);
    const range = asked === "unsatisfiable" ? null : asked;
    if (asked === "unsatisfiable") {
      await file.handle.close();
      return new Response(null, {
        status: 416,
        headers: {
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-store",
          "Content-Range": `bytes */${file.size}`,
        },
      });
    }
    const start = range?.start ?? 0;
    const end = range?.end ?? file.size - 1;
    // Streams the descriptor that was checked, never the path opened again,
    // and only the bytes fstat counted.
    let body: ReadableStream | null = null;
    if (file.size === 0) await file.handle.close();
    else {
      body = Readable.toWeb(file.handle.createReadStream({ start, end })) as ReadableStream;
    }
    return new Response(body, {
      status: range ? 206 : 200,
      headers: {
        ...headers,
        "Content-Length": String(file.size === 0 ? 0 : end - start + 1),
        ...(range ? { "Content-Range": `bytes ${start}-${end}/${file.size}` } : {}),
      },
    });
  });

  return app;
}

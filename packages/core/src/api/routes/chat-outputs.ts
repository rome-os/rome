import { Readable } from "node:stream";
import type { ChatOutputSource, ChatOutputsResponse } from "@rome/api-types/chat-outputs";
import type {
  OutputShareConflict,
  OutputShareRefusal,
  OutputShareRequest,
  OutputShareResult,
  ProjectFileShareRequest,
  ProjectFileShareState,
} from "@rome/api-types/shares";
import { IMAGE_THUMBNAIL_WIDTHS, imageThumbnailWidthOf } from "@rome/api-types/image-thumbnails";
import { type Context, Hono } from "hono";
import type { ChatOutputChanges } from "../../chats/outputs/changes.js";
import { ChatOutputs, type OutputLiveLink } from "../../chats/outputs/chat-outputs.js";
import { ChatOutputsRepository } from "../../chats/outputs/repository.js";
import {
  fileIdentity,
  type ImageThumbnails,
  imageThumbnails,
  THUMBNAIL_IMAGE_TYPES,
} from "../../assets/thumbnails.js";
import { describeFile, parseRangeHeader } from "../../lib/file-browser-server.js";
import { differsFromCopy } from "../../lib/file-hash.js";
import { type FileShareOutcome, parseSharedFile, shareFile } from "../../webchat/shared-files.js";
import { resolveWebchatProjectPath } from "../../webchat/projects.js";
import { isChatOnConnection, ownerOf } from "../../webchat/owner.js";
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
    sharedFiles: async (keys) => {
      const links = new Map<string, OutputLiveLink>();
      for (const link of await deps.webchatRepo.liveSharedFiles(keys)) {
        const file = parseSharedFile(link.snapshot);
        links.set(link.sourceKey, {
          id: link.id,
          size: file?.size ?? null,
          sourceHash: file?.sourceHash ?? null,
          copiedAt: file?.copiedAt ? new Date(file.copiedAt) : null,
        });
      }
      return links;
    },
  });

  /** The chat, and the task chats it started when it is a Concierge chat; null when it is gone. */
  const chatOf = async (
    chatId: string,
  ): Promise<{ taskChats: ChatOutputSource[]; onConnection: boolean } | null> => {
    const chat = await deps.webchatRepo.getSession(chatId);
    if (!chat) return null;
    const tasks = isConciergeChat(chat) ? deps.concierge?.deps.tasks.repo : undefined;
    return {
      taskChats: (await tasks?.taskChatsStartedBy(chat.id, ownerOf(chat))) ?? [],
      // A chat on a connection is read only on the dashboard: it shares nothing.
      onConnection: isChatOnConnection(chat),
    };
  };

  app.get("/chat/sessions/:id/outputs", async (c) => {
    const chatId = c.req.param("id");
    const chat = await chatOf(chatId);
    if (!chat) return c.json({ error: "Session not found" }, 404);
    const { outputs: list, indexing } = await outputs.list(chatId, chat.taskChats);
    return c.json({
      outputs: chat.onConnection
        ? list.map((output) => ({ ...output, shareable: false, share: null }))
        : list,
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
    // with it, and an unchanged file costs no read.
    const etag = `W/"${Math.trunc(file.mtimeMs)}-${file.size}"`;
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

  /** The answer to a share request for the file named `name`, by what sharing it came to. */
  const answerShare = (c: Context, outcome: FileShareOutcome, name: string) => {
    switch (outcome.kind) {
      case "shared":
        return c.json(
          {
            id: outcome.id,
            url: `/share/${outcome.id}`,
            title: name,
            updated: outcome.updated,
          } satisfies OutputShareResult,
          outcome.updated ? 200 : 201,
        );
      case "conflict":
        return c.json(
          {
            error: "This file already has a share link",
            link: { id: outcome.id, url: `/share/${outcome.id}` },
          } satisfies OutputShareConflict,
          409,
        );
      case "refused":
        return refuse(c, outcome.reason);
      case "retry":
        return c.json({ error: "Try again" }, 409);
    }
  };
  const refuse = (c: Context, reason: OutputShareRefusal) =>
    c.json({ error: `This file cannot be shared (${reason})`, reason }, 422);

  // A link to one output's file: a copy of it as it is now, which anyone with
  // the link opens at /share/<token>. A file has one live link; sharing it
  // again gives that link a new copy when `update` says so, and answers 409
  // with the link otherwise. docs/domains/chats.md#share-link
  app.post("/chat/sessions/:id/outputs/:outputId/share", async (c) => {
    const chatId = c.req.param("id");
    const chat = await chatOf(chatId);
    if (!chat) return c.json({ error: "Not found" }, 404);
    const body = await c.req.json<OutputShareRequest>().catch((): OutputShareRequest => ({}));
    const source = await outputs.shareSource(chatId, c.req.param("outputId"), chat.taskChats);
    if (!source) return c.json({ error: "Not found" }, 404);
    if (chat.onConnection) return refuse(c, "on_connection");
    if ("refused" in source) return refuse(c, source.refused);
    const outcome = await shareFile(deps.webchatRepo, {
      chatId,
      source,
      update: body.update === true,
      // The file it read, links resolved, may have moved into memory since the check.
      refuseCopy: async (real) => ((await outputs.isInMemory(real)) ? "memory" : null),
    });
    return answerShare(c, outcome, source.name);
  });

  // A link to one project file, made from the chat whose Projects panel shows
  // it. It works as an output's does, and the file keeps one live link
  // whether it is shared from here or as an output.
  // docs/domains/chats.md#share-link
  app.get("/chat/sessions/:id/files/share", async (c) => {
    const chat = await chatOf(c.req.param("id"));
    if (!chat) return c.json({ error: "Not found" }, 404);
    const source = await outputs.projectFileShareSource(c.req.query("path") ?? "");
    if (!source) return c.json({ error: "Not found" }, 404);
    const live = await deps.webchatRepo.getLiveSharedFile(source.key);
    const copy = live ? parseSharedFile(live.snapshot) : null;
    const reason: OutputShareRefusal | null = chat.onConnection
      ? "on_connection"
      : (source.refused ?? null);
    return c.json({
      shareable: reason === null,
      reason,
      // A chat on a connection is read only, as its outputs list says.
      share:
        live && !chat.onConnection
          ? {
              id: live.id,
              url: `/share/${live.id}`,
              stale:
                source.refused === undefined && copy !== null
                  ? await differsFromCopy(source.path, copy)
                  : false,
            }
          : null,
    } satisfies ProjectFileShareState);
  });

  app.post("/chat/sessions/:id/files/share", async (c) => {
    const chatId = c.req.param("id");
    const chat = await chatOf(chatId);
    if (!chat) return c.json({ error: "Not found" }, 404);
    const body = await c.req
      .json<ProjectFileShareRequest>()
      .catch((): ProjectFileShareRequest => ({ path: "" }));
    const source = await outputs.projectFileShareSource(
      typeof body.path === "string" ? body.path : "",
    );
    if (!source) return c.json({ error: "Not found" }, 404);
    if (chat.onConnection) return refuse(c, "on_connection");
    if (source.refused) return refuse(c, source.refused);
    const outcome = await shareFile(deps.webchatRepo, {
      chatId,
      source,
      update: body.update === true,
      refuseCopy: (real) => outputs.projectCopyRefusal(real),
    });
    return answerShare(c, outcome, source.name);
  });

  return app;
}

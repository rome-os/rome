import { lstat } from "node:fs/promises";
import { Hono, type Handler } from "hono";
import type { SharedFilePayload } from "@rome/api-types/shares";
import {
  createAssetHandler,
  createStreamResponse,
  createDownloadHandler,
  createFileGetHandler,
  createResolveHandler,
  createSearchHandler,
  createTreeHandler,
  encodeContentDispositionFileName,
  type FileBrowserScope,
} from "../../lib/file-browser-server.js";
import { PROJECTS_IGNORED_NAMES, PROJECTS_SEARCH_GLOBS } from "../../lib/project-entry-policy.js";
import { ensureProjectsRootInitialized } from "../../paths.js";
import {
  resolveProjectWorkingDirWithinRoot,
  resolveWebchatProjectPath,
} from "../../webchat/projects.js";
import { createLogger } from "../../logger.js";
import { SHARE_ROBOTS } from "../../lib/share-robots.js";
import type { StoredSharedChat } from "../../webchat/repository.js";
import type { ApiDeps } from "../deps.js";
import { parseSharedFile, sharedCopyPath } from "../../webchat/shared-files.js";
import { rangeOf } from "./chat-outputs.js";

// Only these open in the browser; anything else, html and svg's scripts
// included, downloads or runs nothing (`sandbox`).
const INLINE_KINDS = new Set(["image", "video", "audio", "pdf"]);
const CSP = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'";

const log = createLogger("api:share");

/**
 * Public, login-free surface for shared chats. The auth edge waves through
 * `/api/share/*` (see `PUBLIC_API_PATHS`); the bearer token in the path is the
 * only credential, so every handler resolves the share first and 404s when it's
 * missing or revoked. Share *management* (create/list/revoke) lives under
 * `/chat/...` in webchat.ts so it stays behind the cookie gate.
 */
export function shareRoutes(deps: ApiDeps): Hono {
  const app = new Hono();
  const projectsRoot = ensureProjectsRootInitialized();

  // Every public read, found or not, tells crawlers to keep out.
  app.use("/share/*", async (c, next) => {
    await next();
    c.header("X-Robots-Tag", SHARE_ROBOTS);
  });

  // Read-only snapshot: returns the frozen chat + widget layout for the token,
  // or the file a file link opens.
  app.get("/share/:token", async (c) => {
    const token = c.req.param("token");
    const share = await deps.webchatRepo.getSharedChat(token);
    if (!share) return c.json({ error: "Share not found" }, 404);
    if (share.kind === "file") {
      const file = parseSharedFile(share.snapshot);
      if (!file) return c.json({ error: "Corrupt share" }, 500);
      const { asset: _asset, sourceHash: _sourceHash, ...shown } = file;
      return c.json({
        id: share.id,
        kind: "file",
        title: share.title,
        file: shown,
        contentUrl: `/api/share/${encodeURIComponent(token)}/file`,
      } satisfies SharedFilePayload);
    }

    let snapshot: unknown;
    let layout: unknown;
    try {
      snapshot = JSON.parse(share.snapshot);
      layout = JSON.parse(share.layout);
    } catch (err) {
      log.error("shared_chat_parse_failed", { token, error: String(err) });
      return c.json({ error: "Corrupt share" }, 500);
    }
    return c.json({ id: share.id, kind: "chat", title: share.title, snapshot, layout });
  });

  // The copy a file link opens. Never cached, so a link updated or revoked
  // answers so at the next request. Only what a browser draws without running
  // anything opens in it; the rest downloads, as on the asset route.
  app.get("/share/:token/file", async (c) => {
    const notFound = () => c.json({ error: "Share not found" }, 404);
    const share = await deps.webchatRepo.getSharedChat(c.req.param("token"));
    // A link that reads live would read here; every link today reads its copy.
    if (!share || share.kind !== "file" || share.mode !== "snapshot") return notFound();
    const file = parseSharedFile(share.snapshot);
    if (!file) return notFound();
    const path = sharedCopyPath(file);
    let size: number;
    try {
      // lstat: a link planted in the store is never followed.
      const info = await lstat(path);
      if (!info.isFile()) return notFound();
      size = info.size;
    } catch {
      return notFound();
    }
    const inline = INLINE_KINDS.has(file.fileKind) && c.req.query("download") === undefined;
    const headers: Record<string, string> = {
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "Content-Disposition": encodeContentDispositionFileName(
        file.name,
        inline ? "inline" : "attachment",
      ),
      "Content-Type": file.mimeType,
      "X-Content-Type-Options": "nosniff",
    };
    // Any policy on a PDF blanks the browser's own viewer.
    if (file.fileKind !== "pdf") headers["Content-Security-Policy"] = `${CSP}; sandbox`;
    const asked = rangeOf(c.req.header("range"), size);
    if (asked === "unsatisfiable") {
      return new Response(null, {
        status: 416,
        headers: { ...headers, "Content-Range": `bytes */${size}` },
      });
    }
    const send = (status: number, extra: Record<string, string>, start?: number, end?: number) =>
      c.req.method === "HEAD"
        ? new Response(null, { status, headers: { ...headers, ...extra } })
        : createStreamResponse(path, status, { ...headers, ...extra }, start, end);
    if (!asked) return send(200, { "Content-Length": String(size) });
    return send(
      206,
      {
        "Content-Length": String(asked.end - asked.start + 1),
        "Content-Range": `bytes ${asked.start}-${asked.end}/${size}`,
      },
      asked.start,
      asked.end,
    );
  });

  // Whether a frozen layout actually shared a projects tile. A chat-only share
  // must NOT expose `/projects/*` just because its token is live, so the gate is
  // the layout's content, not merely a valid token.
  const layoutHasProjectsWidget = (rawLayout: string): boolean => {
    try {
      const layout = JSON.parse(rawLayout);
      return (
        Array.isArray(layout) &&
        layout.some(
          (item) =>
            item && typeof item === "object" && (item as { type?: unknown }).type === "projects",
        )
      );
    } catch {
      return false;
    }
  };

  // The real project dir this share is scoped to, or null if it can't/shouldn't
  // serve files (revoked, no projects tile, no/invalid stored project path, or a
  // project dir that is missing or leaves the projects root through a symlink).
  // A non-null result is guaranteed to sit inside the real projects root.
  const projectRootForShare = async (share: StoredSharedChat): Promise<string | null> => {
    if (!share.projectPath || !layoutHasProjectsWidget(share.layout)) return null;
    try {
      // resolveWebchatProjectPath normalizes and rejects traversal (`..`,
      // absolute, backslash). The real-path check then catches a project dir, or
      // a parent of a nested one, that is itself a symlink out of the root.
      return await resolveProjectWorkingDirWithinRoot(
        resolveWebchatProjectPath(share.projectPath, projectsRoot),
        projectsRoot,
      );
    } catch {
      return null;
    }
  };

  // Scope is per-request so asset URLs embed the request's own token. logicalRoot
  // stays "projects" while rootDir is the project dir, so the frozen layout's
  // project-relative `selectedPath` (rewritten at share time) stays addressable.
  const scopeFor = (token: string, rootDir: string): FileBrowserScope => ({
    assetBasePath: `/api/share/${encodeURIComponent(token)}/projects/asset`,
    confineToRealRoot: true,
    ignoredNames: PROJECTS_IGNORED_NAMES,
    logicalRoot: "projects",
    rootDir,
  });

  // Read-only projects file browser, token-gated AND project-scoped: every
  // request resolves the share, 404s unless it's live with a projects tile and a
  // valid project, then roots the browser at that one project dir — so a link
  // exposes that project's files read-only, never the whole projects root. The
  // scope confines real paths too, so a symlink inside the project cannot reach
  // files outside it.
  const readHandler =
    (make: (scope: FileBrowserScope) => Handler): Handler =>
    async (c, next) => {
      const token = c.req.param("token") ?? "";
      const share = token ? await deps.webchatRepo.getSharedChat(token) : null;
      const rootDir = share ? await projectRootForShare(share) : null;
      if (!rootDir) return c.json({ error: "Share not found" }, 404);
      return make(scopeFor(token, rootDir))(c, next);
    };

  app.get("/share/:token/projects/tree", readHandler(createTreeHandler));
  app.get("/share/:token/projects/resolve", readHandler(createResolveHandler));
  app.get("/share/:token/projects/file", readHandler(createFileGetHandler));
  app.get("/share/:token/projects/asset", readHandler(createAssetHandler));
  app.get("/share/:token/projects/asset/:fileName", readHandler(createAssetHandler));
  app.get("/share/:token/projects/download", readHandler(createDownloadHandler));
  app.get(
    "/share/:token/projects/search",
    readHandler((scope) =>
      createSearchHandler({
        ...scope,
        searchGlobs: PROJECTS_SEARCH_GLOBS,
      }),
    ),
  );

  return app;
}

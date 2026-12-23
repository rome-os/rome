import { http, HttpResponse } from "msw";
import type { ChatOutputDto } from "@rome/api-types/chat-outputs";
import { describeFile } from "@rome/api-types/file-kinds";
import { fileOfChatLink, MARKDOWN_LINK } from "@rome/api-types/chat-file-links";
import type { ChatShareFile, SharedChatFile, SharedFilePayload } from "@rome/api-types/shares";
import type { ChatMessage, ChatSession } from "@/lib/chat-types";
import type { SharedChatPayload } from "@/lib/chat-api";
import { CONCIERGE_CHAT_ID } from "@/hooks/use-concierge";
import { outputShareLinks, outputsOf } from "./chat-outputs";

// Share links, held in memory: a chat's selected turns, frozen at share time,
// or one of its outputs or project files, read back on `/share/:token`. Mirrors
// `/chat/sessions/:id/share`, the listing and the revoke in
// packages/core/src/api/routes/webchat.ts, the output share in
// chat-outputs.ts, and the public read in share.ts.

interface MockShare {
  sessionId: string;
  createdAt: string;
  payload: SharedChatPayload | SharedFilePayload;
  /** The output a file link copies. */
  outputId?: string;
  /** The project file a file link copies, `projects/…`. */
  projectPath?: string;
}

let nextToken = 1;

/** The files turns `turnIds` link, by the path a message gives each. The mock has no memory file to share. */
function filesOf(messages: ChatMessage[], turnIds: ReadonlySet<string>) {
  const files = new Map<string, ChatShareFile>();
  for (const message of messages) {
    if (message.role === "trace" || !message.turnId || !turnIds.has(message.turnId)) continue;
    for (const [, bracketed, angled, bare] of message.content.matchAll(MARKDOWN_LINK)) {
      const label = bracketed.replace(/^!?\[|\]$/g, "");
      const file = fileOfChatLink(angled ?? bare, window.location.host);
      if (!file || files.has(file)) continue;
      const own = file.slice(file.lastIndexOf("/") + 1);
      const name = file.startsWith("/api/") && /\.\w+$/.test(label) ? label : own;
      const reason = file.startsWith("/memory/") ? ("memory" as const) : null;
      const size = reason ? null : 48_213;
      files.set(file, {
        id: file,
        name,
        link: file,
        fileKind: describeFile(name).kind,
        size,
        reason,
      });
    }
  }
  return files;
}

export function shareHandlers(sessions: ChatSession[], transcripts: Record<string, ChatMessage[]>) {
  const shares = new Map<string, MockShare>();
  const save = (
    sessionId: string,
    title: string,
    messages: ChatMessage[],
    agentName: string | undefined,
    files: SharedChatFile[],
  ) => {
    const id = `mock-share-${nextToken++}`;
    const payload: SharedChatPayload = {
      id,
      title,
      createdAt: new Date().toISOString(),
      snapshot: { mainSessionId: sessionId, messages, traces: {}, agentName },
      layout: [],
      files,
    };
    shares.set(id, { sessionId, createdAt: new Date().toISOString(), payload });
    return HttpResponse.json({ id, url: `/share/${id}`, title }, { status: 201 });
  };

  const summary = (share: MockShare) => ({
    id: share.payload.id,
    title: share.payload.title,
    url: `/share/${share.payload.id}`,
    createdAt: share.createdAt,
    kind: share.payload.kind ?? "chat",
    previewUrl:
      share.payload.kind === "file" ? share.payload.contentUrl : `/share/${share.payload.id}`,
  });

  /** Gives `output` a file link, or `existing` a new copy; answers the link's token. */
  const shareFile = (chatId: string, output: ChatOutputDto, existing?: MockShare) => {
    const id = existing?.payload.id ?? `mock-share-${nextToken++}`;
    const described = describeFile(output.name);
    shares.set(id, {
      sessionId: existing?.sessionId ?? chatId,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
      outputId: output.id,
      payload: {
        id,
        kind: "file",
        title: output.name,
        file: {
          name: output.name,
          mimeType: described.mimeType,
          fileKind: described.kind,
          size: 48_213,
          copiedAt: new Date().toISOString(),
        },
        contentUrl: output.contentUrl ?? "",
      },
    });
    outputShareLinks.set(output.id, { id, stale: false });
    return id;
  };

  /** The output written at project file `path`, which shares its one link. */
  const outputAt = (chatId: string, path: string) =>
    outputsOf(chatId).find((output) => output.link === `/${path}`);

  /** Gives project file `path` a file link, or `existing` a new copy; answers the token. */
  const shareProjectPath = (chatId: string, path: string, existing?: MockShare) => {
    const id = existing?.payload.id ?? `mock-share-${nextToken++}`;
    const name = path.slice(path.lastIndexOf("/") + 1);
    const described = describeFile(name);
    shares.set(id, {
      sessionId: existing?.sessionId ?? chatId,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
      projectPath: path,
      payload: {
        id,
        kind: "file",
        title: name,
        file: {
          name,
          mimeType: described.mimeType,
          fileKind: described.kind,
          size: 1_024,
          copiedAt: new Date().toISOString(),
        },
        contentUrl: `/api/projects/asset?path=${encodeURIComponent(path)}`,
      },
    });
    return id;
  };

  // The demo's trip plan was shared, then changed, so its menu offers Update.
  const plan = outputsOf(CONCIERGE_CHAT_ID).find((output) => output.id === "out-notes");
  if (plan && !outputShareLinks.has(plan.id)) {
    const id = shareFile(CONCIERGE_CHAT_ID, plan);
    outputShareLinks.set(plan.id, { id, stale: true });
  }

  return [
    http.post("/api/chat/sessions/:id/outputs/:outputId/share", async ({ params, request }) => {
      const chatId = String(params.id);
      const output = outputsOf(chatId).find((entry) => entry.id === params.outputId);
      if (!output?.shareable || !output.contentUrl) {
        return HttpResponse.json({ error: "Not found" }, { status: 404 });
      }
      const { update } = (await request.json().catch(() => ({}))) as { update?: boolean };
      const existing = [...shares.values()].find((share) => share.outputId === output.id);
      if (existing && !update) {
        const link = { id: existing.payload.id, url: `/share/${existing.payload.id}` };
        return HttpResponse.json({ error: "Already shared", link }, { status: 409 });
      }
      const id = shareFile(chatId, output, existing);
      return HttpResponse.json(
        { id, url: `/share/${id}`, title: output.name, updated: Boolean(existing) },
        { status: existing ? 200 : 201 },
      );
    }),
    // A project file's link, from the chat whose Projects panel shows it.
    // A file an output wrote there keeps that output's link.
    http.get("/api/chat/sessions/:id/files/share", ({ params, request }) => {
      const chatId = String(params.id);
      const path = new URL(request.url).searchParams.get("path") ?? "";
      if (!path.startsWith("projects/")) {
        return HttpResponse.json({ error: "Not found" }, { status: 404 });
      }
      const output = outputAt(chatId, path);
      const own = [...shares.values()].find((share) => share.projectPath === path);
      const share = output
        ? (output.share ?? null)
        : own
          ? { id: own.payload.id, url: `/share/${own.payload.id}`, stale: false }
          : null;
      return HttpResponse.json({ shareable: true, reason: null, share });
    }),
    http.post("/api/chat/sessions/:id/files/share", async ({ params, request }) => {
      const chatId = String(params.id);
      const { path = "", update } = (await request.json().catch(() => ({}))) as {
        path?: string;
        update?: boolean;
      };
      if (!path.startsWith("projects/")) {
        return HttpResponse.json({ error: "Not found" }, { status: 404 });
      }
      const output = outputAt(chatId, path);
      const existing = [...shares.values()].find((share) =>
        output ? share.outputId === output.id : share.projectPath === path,
      );
      if (existing && !update) {
        const link = { id: existing.payload.id, url: `/share/${existing.payload.id}` };
        return HttpResponse.json({ error: "Already shared", link }, { status: 409 });
      }
      const id = output
        ? shareFile(chatId, output, existing)
        : shareProjectPath(chatId, path, existing);
      const title = path.slice(path.lastIndexOf("/") + 1);
      return HttpResponse.json(
        { id, url: `/share/${id}`, title, updated: Boolean(existing) },
        { status: existing ? 200 : 201 },
      );
    }),
    http.post("/api/chat/sessions/:id/share/files", async ({ params, request }) => {
      const { turnIds = [] } = (await request.json()) as { turnIds?: string[] };
      const files = filesOf(transcripts[String(params.id)] ?? [], new Set(turnIds));
      return HttpResponse.json({ files: [...files.values()] });
    }),
    http.post("/api/chat/sessions/:id/share", async ({ params, request }) => {
      const sessionId = String(params.id);
      const session = sessions.find((s) => s.id === sessionId);
      if (!session) return HttpResponse.json({ error: "Session not found" }, { status: 404 });
      const body = (await request.json().catch(() => ({}))) as {
        turnIds?: string[];
        agentName?: string;
        files?: string[];
      };
      const turnIds = new Set(body.turnIds ?? []);
      const messages = (transcripts[sessionId] ?? []).filter(
        (m) => m.turnId && turnIds.has(m.turnId),
      );
      if (messages.length === 0) {
        return HttpResponse.json(
          { error: "No messages match the selected turns" },
          { status: 400 },
        );
      }
      const carried = [...filesOf(messages, turnIds)]
        .filter(([, file]) => body.files?.includes(file.id))
        .map(([link, { name, size }], index): SharedChatFile => {
          const { mimeType, kind } = describeFile(name);
          return {
            id: `${index + 1}${name.slice(name.lastIndexOf("."))}`,
            name,
            mimeType,
            fileKind: kind,
            size: size ?? 0,
            copiedAt: new Date().toISOString(),
            links: [link],
            contentUrl: link.startsWith("/projects/")
              ? `/api/projects/asset?path=${encodeURIComponent(link.slice(1))}`
              : link,
          };
        });
      return save(sessionId, session.name, messages, body.agentName?.trim() || undefined, carried);
    }),
    http.get("/api/chat/sessions/:id/shares", ({ params }) =>
      HttpResponse.json(
        [...shares.values()]
          .filter((share) => share.sessionId === params.id)
          .reverse()
          .map(summary),
      ),
    ),
    http.delete("/api/chat/shares/:shareId", ({ params }) => {
      const share = shares.get(String(params.shareId));
      if (!share) return HttpResponse.json({ error: "Share not found" }, { status: 404 });
      shares.delete(String(params.shareId));
      if (share.outputId) outputShareLinks.delete(share.outputId);
      return HttpResponse.json({ ok: true });
    }),
    http.get("/api/share/:token", ({ params }) => {
      const share = shares.get(String(params.token));
      return share
        ? HttpResponse.json(share.payload)
        : HttpResponse.json({ error: "Share not found" }, { status: 404 });
    }),
  ];
}

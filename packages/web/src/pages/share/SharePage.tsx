import { useEffect, useMemo, useState } from "react";
import { useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useDocumentTitle } from "@/hooks/use-document-title";
import type { SharedFilePayload } from "@rome/api-types/shares";
import { fetchSharedChat, type SharedChatPayload } from "@/lib/chat-api";
import { PublicFreeGrid } from "./PublicFreeGrid";
import { ShareHeader, useNoIndex } from "./ShareBranding";
import { SharedFileView } from "./SharedFileView";

type LoadState =
  | { status: "loading" }
  | { status: "missing" }
  | { status: "error" }
  | { status: "ready"; payload: SharedChatPayload | SharedFilePayload };

// Public, login-free entry point for a shared chat or file. Mounted OUTSIDE
// the auth shell (App.tsx), so a guest reaches it with no session. Renders the
// frozen chat + live app/projects widgets via PublicFreeGrid, or the shared
// file, under Rome's header, and keeps search engines out while mounted.
export default function SharePage() {
  const { token, fileId } = useParams<{ token: string; fileId?: string }>();
  const { t } = useTranslation("chat");
  const [state, setState] = useState<LoadState>({ status: "loading" });

  useEffect(() => {
    if (!token) {
      setState({ status: "missing" });
      return;
    }
    let cancelled = false;
    setState({ status: "loading" });
    fetchSharedChat(token)
      .then((payload) => {
        if (cancelled) return;
        setState(payload ? { status: "ready", payload } : { status: "missing" });
      })
      .catch(() => {
        if (!cancelled) setState({ status: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  // A file the chat's link carries, on its own page.
  const carried =
    fileId && state.status === "ready" && state.payload.kind !== "file"
      ? (state.payload.files?.find((file) => file.id === fileId) ?? null)
      : null;
  const title = carried?.name ?? (state.status === "ready" ? state.payload.title : null);
  useDocumentTitle(title);
  useNoIndex();

  const chat = useMemo(() => {
    if (state.status !== "ready" || state.payload.kind === "file") return null;
    const { snapshot, title, createdAt } = state.payload;
    return {
      title,
      createdAt,
      messages: snapshot.messages,
      mainSessionId: snapshot.mainSessionId,
      agentName: snapshot.agentName,
      layout: state.payload.layout ?? [],
      files: state.payload.files ?? [],
    };
  }, [state]);

  if (state.status === "loading") {
    return (
      <div className="flex min-h-dvh items-center justify-center pb-safe pt-safe text-ui text-muted-foreground">
        {t("share.loading", "Loading…")}
      </div>
    );
  }

  if (state.status === "ready" && state.payload.kind === "file") {
    return <SharedFileView payload={state.payload} />;
  }

  if (carried && token && state.status === "ready") {
    return (
      <SharedFileView
        payload={{ file: carried, contentUrl: carried.contentUrl }}
        chat={{ page: `/share/${encodeURIComponent(token)}`, title: state.payload.title }}
      />
    );
  }

  if (state.status === "missing" || state.status === "error" || !chat || fileId) {
    return (
      <div className="flex min-h-dvh flex-col pt-safe">
        <ShareHeader />
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
          <h1 className="text-title text-foreground">
            {t("share.unavailableTitle", "This shared chat is unavailable")}
          </h1>
          <p className="max-w-md text-ui text-muted-foreground">
            {t("share.unavailableBody", "The link may have been revoked or is no longer valid.")}
          </p>
        </div>
      </div>
    );
  }

  return <PublicFreeGrid placements={chat.layout} token={token!} chat={chat} />;
}

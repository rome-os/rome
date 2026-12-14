import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { toast } from "sonner";
import { AppAccessPanel } from "@/components/app-access-panel";
import { AppAskRome, AppPageAskRome } from "@/components/app-ask-rome";
import { AppChatButton } from "@/components/app-chat-button";
import { RomeAppHost } from "@/components/rome-app-host";
import { VisitorChatPage } from "@/components/visitor-chat/VisitorChat";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { useRecordAppOpened } from "@/hooks/use-recent-apps";
import { useTheme } from "@/hooks/use-theme";
import { getActiveLocale } from "@/i18n";
import { useOpenAppChat } from "@/lib/app-chat";
import { APP_CHANGED_MESSAGE } from "@/pages/free/widget-links";

interface AppManifestResponse {
  appId: string;
  appName: string;
  entryUrl: string;
  styleUrls: string[];
  accessMode?: "private" | "public" | "cloud-email";
  callerAccessAllowed?: boolean;
  /** Whether the caller may enter the dashboard: the guardian or a member. */
  dashboardAccessAllowed?: boolean;
  /** Visitors may chat about the app (docs/domains/chats.md#visitor-chat). */
  visitorChat?: boolean;
  iconUrl?: string | null;
  bootstrap: {
    appId: string;
    version: string;
    routeBase: string;
    routePath: string;
    apiBase: string;
    assetBase: string;
    shell: { theme: "light" | "dark"; themeName: string; mode: "embedded" | "full" };
    caller?:
      | { kind: "guardian"; userId: string }
      | { kind: "visitor"; accountId: string; email: string }
      | { kind: "anonymous" };
    globalParams?: Record<string, never>;
  };
}

export default function AppFullPage() {
  const { t } = useTranslation("apps");
  const { resolved: theme, theme: themeName } = useTheme();
  const params = useParams<{ appId: string; "*"?: string }>();
  const appId = params.appId;
  const splat = params["*"] ?? "";
  const [manifest, setManifest] = useState<AppManifestResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const location = useLocation();
  const navigate = useNavigate();
  // The visitor's chat is open, so a reload or a sign-in comes back to it.
  const chatOpen = new URLSearchParams(location.search).has("chat");
  const isTopLevel = typeof window !== "undefined" && window.self === window.top;
  // Bumped when the app's tab says the app changed, to read the manifest again.
  const [manifestReads, setManifestReads] = useState(0);

  useDocumentTitle(manifest?.appName ?? null);

  useEffect(() => {
    if (!appId) return;
    let cancelled = false;
    const query = new URLSearchParams({ mode: "full", path: splat });
    fetch(`/api/apps/${encodeURIComponent(appId)}/manifest?${query}`, {
      credentials: "include",
      cache: "no-store",
    })
      .then(async (response) => {
        if (!response.ok) {
          const data = (await response.json().catch(() => null)) as { error?: string } | null;
          throw new Error(data?.error || t("full.errors.loadFailed"));
        }
        return (await response.json()) as AppManifestResponse;
      })
      .then((data) => {
        if (cancelled) return;
        setManifest(data);
        setError(null);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [appId, splat, t, manifestReads]);

  // In a chat's side panel, the app's tab says when the app changed
  // (AppWidget), and the manifest is read again.
  useEffect(() => {
    if (isTopLevel) return;
    function onMessage(event: MessageEvent) {
      if (event.origin !== window.location.origin || event.source !== window.parent) return;
      const data = event.data as { type?: unknown } | null;
      if (data?.type === APP_CHANGED_MESSAGE) setManifestReads((n) => n + 1);
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [isTopLevel]);

  // RomeAppHost mounts the app again when `entryUrl` or the `styleUrls`
  // reference changes. A manifest read again with the same stylesheets keeps
  // the same reference, so a change that left the web bundle alone, such as a
  // backend-only reinstall, leaves the app as it is (as in AppEmbeddedPage).
  const styleUrlsKey = (manifest?.styleUrls ?? []).join("\n");
  const styleUrls = useMemo(() => manifest?.styleUrls ?? [], [styleUrlsKey]);

  // A new web bundle of the same app was mounted: say which version it is.
  const shownBundle = useRef<{ appId: string; key: string } | null>(null);
  const manifestAppId = manifest?.appId;
  const bundleKey = manifest ? `${manifest.entryUrl}\n${styleUrlsKey}` : null;
  const version = manifest?.bootstrap.version;
  useEffect(() => {
    if (!manifestAppId || bundleKey === null) return;
    const shown = shownBundle.current;
    shownBundle.current = { appId: manifestAppId, key: bundleKey };
    if (shown?.appId === manifestAppId && shown.key !== bundleKey) {
      toast.success(t("full.updated", { version }));
    }
  }, [manifestAppId, bundleKey, version, t]);

  // Only a top-level visit counts as the guardian opening the app. Split view
  // mounts this same page inside an iframe for every tile of a restored chat
  // layout, and those mounts are the layout coming back, not a choice — letting
  // them count would reorder the sidebar's Recent zone on every session visit.
  // Guardian only, as in AppEmbeddedPage.
  const isGuardian = manifest?.bootstrap.caller?.kind === "guardian";
  useRecordAppOpened(appId, isGuardian && isTopLevel);

  // The guardian or a member on a shared app's page chats with it in their own
  // app main chat, as from the app's dashboard page, never in a visitor chat.
  // Not inside a chat's side pane, which is that chat already.
  const member =
    manifest?.visitorChat === true &&
    isTopLevel &&
    (isGuardian || manifest.dashboardAccessAllowed === true);
  const openAppChat = useOpenAppChat();
  // Signed in from a visitor chat's sign-in, which comes back with `?chat`, as
  // a member: their own app main chat opens instead. `?chat` goes first, in
  // place, so Back from the chat lands on the app, not on this hand-off again.
  // The ref holds while the replace renders, and through StrictMode's rerun.
  const openedOwnChat = useRef(false);
  useEffect(() => {
    if (!member || !chatOpen || !appId || openedOwnChat.current) return;
    openedOwnChat.current = true;
    const rest = new URLSearchParams(location.search);
    rest.delete("chat");
    const search = rest.toString();
    navigate({ search: search ? `?${search}` : "" }, { replace: true });
    openAppChat(appId);
  }, [member, chatOpen, appId, openAppChat, location.search, navigate]);

  if (error) {
    return (
      <main className="min-h-dvh bg-app-canvas pb-safe pt-safe">
        <div className="p-8">
          <Alert variant="destructive" className="mx-auto max-w-xl rounded-16 p-6">
            <AlertTitle className="text-title">{t("full.failedTitle")}</AlertTitle>
            <AlertDescription className="mt-2">{error}</AlertDescription>
          </Alert>
        </div>
      </main>
    );
  }

  if (!manifest) return null;

  if (manifest.accessMode === "cloud-email" && manifest.callerAccessAllowed !== true) {
    return (
      <main className="flex min-h-dvh items-center bg-app-canvas pb-safe pt-safe">
        <div className="w-full p-8">
          <AppAccessPanel
            appId={manifest.appId}
            appName={manifest.appName}
            visitorEmail={
              manifest.bootstrap.caller?.kind === "visitor" ? manifest.bootstrap.caller.email : null
            }
          />
        </div>
      </main>
    );
  }

  const bootstrap = {
    ...manifest.bootstrap,
    shell: {
      ...manifest.bootstrap.shell,
      theme,
      themeName,
      locale: getActiveLocale(),
    },
  };

  const app = (
    <RomeAppHost
      appId={manifest.appId}
      appName={manifest.appName}
      entryUrl={manifest.entryUrl}
      styleUrls={styleUrls}
      bootstrap={bootstrap}
    />
  );

  // A visitor chats about a shared app here; the guardian and the members
  // chat with it in their app main chat (`member` above). Someone not signed
  // in sees the chat too, and signs in where its composer would be.
  const caller = manifest.bootstrap.caller;
  const visitorChat =
    manifest.visitorChat === true &&
    caller?.kind !== "guardian" &&
    manifest.dashboardAccessAllowed !== true &&
    (caller?.kind === "visitor" ? manifest.callerAccessAllowed === true : true);
  if (visitorChat) {
    return (
      <VisitorChatPage
        appId={manifest.appId}
        appName={manifest.appName}
        iconUrl={manifest.iconUrl ?? null}
        signedIn={caller?.kind === "visitor"}
        chatOpen={chatOpen}
        onCloseChat={() => navigate({ search: "" }, { replace: true })}
        app={app}
        chatButton={
          <AppChatButton
            appId={manifest.appId}
            appName={manifest.appName}
            besideActions={false}
            onOpen={() => navigate({ search: "?chat" })}
          />
        }
      />
    );
  }

  return (
    <main className="min-h-dvh bg-app-canvas pb-safe pt-safe">
      {app}
      {member ? (
        <>
          <AppChatButton appId={manifest.appId} appName={manifest.appName} besideActions={false} />
          <AppPageAskRome appId={manifest.appId} appName={manifest.appName} />
        </>
      ) : null}
      {/* In a chat's side panel, text selected in the app can be asked about in the chat. */}
      {isTopLevel ? null : <AppAskRome appId={manifest.appId} />}
    </main>
  );
}

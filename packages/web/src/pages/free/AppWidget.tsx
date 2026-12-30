import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { appDisplayName } from "@/lib/app-display-name";
import {
  APP_ASK_ROME_ADD,
  APP_ASK_ROME_OFF,
  APP_ASK_ROME_ON,
  APP_ASK_ROME_READY,
  appComment,
  appPageOf,
} from "@/components/chat/reply/app-quote";
import {
  ASK_ROME_COMMENT_EVENT,
  type AskRomeComment,
} from "@/components/chat/reply/comment-sources";
import { useAppCatalogEvents } from "@/hooks/use-app-catalog-events";
import { useAppsList } from "@/hooks/use-apps";
import { hasSession, useAuthStateSnapshot } from "@/lib/auth-state";
import { trackWidgetRender } from "@/lib/analytics";
import { APP_CHANGED_MESSAGE, buildFullAppPath } from "./widget-links";
import { useWorkspaceContextRegistry } from "./workspace-context";
import { useWorkspaceEventBus } from "./workspace-event-bus";

// Wire contract with the app-web-sdk global-params channel: the app
// posts READY once its SDK is live, we answer with the current host context, and
// re-post on change. Keep in sync with packages/app-web-sdk runtime.
const GLOBAL_PARAMS_MESSAGE = "rome:global-params";
const GLOBAL_PARAMS_READY = "rome:global-params:ready";

/** What the tab answers its page about Ask Rome. */
const ASK_ROME_ANSWERS = {
  none: { type: APP_ASK_ROME_OFF },
  text: { type: APP_ASK_ROME_ON, textOnly: true },
  all: { type: APP_ASK_ROME_ON },
};

interface AppWidgetProps {
  appId: string;
  /**
   * Workspace placement id — used to register the iframe ref so the
   * workspace-context registry can read its URL at turn-send time.
   */
  placementId?: string;
  /**
   * The chat session this dashboard is showing. Delivered to the app over the
   * global-params channel (NOT the URL query — the query is the app's own) as
   * `globalParams.chatSessionId`, so a session-aware app (e.g. the Workflow
   * Studio storyboard panel) scopes itself to the active conversation and
   * updates in place when it changes.
   */
  sessionId?: string | null;
  /**
   * Marks this mount as a suspendable-action surface (delivered as
   * `globalParams.interaction`), so the app shows its own Done/Cancel and drives
   * resolution via the app-web-sdk bridge.
   */
  interaction?: boolean;
  /**
   * False when the chat takes no comments, as a chat on a connection, which is
   * read only: the app's page then offers no Ask Rome.
   */
  takesComments?: boolean;
  /** The chat takes no files, so a picture in the app offers no Ask Rome. */
  textOnly?: boolean;
  /** In-app route — rides the src path (`/full/apps/<appId>/<route>`). */
  route?: string;
  /** Flat scalar params appended to the src as query keys (e.g. `orderId`). */
  params?: Record<string, string | number | boolean>;
  dragging: boolean;
}

export function AppWidget({
  appId,
  placementId,
  sessionId,
  interaction,
  takesComments: chatTakesComments = true,
  textOnly = false,
  route,
  params,
  dragging,
}: AppWidgetProps) {
  // `route` is the app's own route: it rides the PATH after the appId, which the
  // host forwards to the app as `bootstrap.routePath` (App.tsx `/full/apps/:appId/*`
  // → AppFullPage). `params` is the app's own query — host context (session,
  // interaction) is NOT mixed in here; it rides the global-params channel below.
  // Freeze the app's own route/params at mount. After mount the iframe owns its
  // navigation; the host *reads* that live location back into the placement
  // (use-free-cells `updatePlacementLink`) purely to persist it, and must not
  // feed it back as a fresh `src` — that would reload the iframe out from under
  // the user (and self-trigger on every capture). An agent retarget instead
  // arrives as a new placement id (a fresh mount), so it still takes effect.
  const [frozen] = useState<{ route?: string; params?: AppWidgetProps["params"] }>(() => ({
    route,
    params,
  }));
  const src = buildFullAppPath(appId, frozen.route, frozen.params);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const registry = useWorkspaceContextRegistry();
  // The frame's accessible name must match the tile header, which renders the
  // installed app's display name, or a generic label until the catalog loads.
  const { apps } = useAppsList();
  const { t } = useTranslation("common");
  const frameTitle = appDisplayName(appId, apps, t("nav.apps"));

  // Host runtime context handed to the app out-of-band: the chat
  // session this tile is bound to + whether it's an interaction surface. Kept
  // off the iframe `src` so the URL query stays purely the app's own. Unlike
  // `route`/`params` this stays LIVE — when a draft promotes to a real session
  // (or the conversation switches) the app updates in place rather than the
  // tile reloading.
  const globalParams = useMemo(() => {
    const params: { chatSessionId?: string; interaction?: boolean } = {};
    if (sessionId) params.chatSessionId = sessionId;
    if (interaction) params.interaction = true;
    return params;
  }, [sessionId, interaction]);
  // Latest value for the ready handler (which has stable deps and would
  // otherwise close over a stale snapshot).
  const globalParamsRef = useRef(globalParams);
  globalParamsRef.current = globalParams;

  // Answer the app's ready handshake with the current context. The app may post
  // ready again after an iframe reload, so this keeps responding for the mount's
  // whole life.
  useEffect(() => {
    function onMessage(event: MessageEvent) {
      if (event.origin !== window.location.origin) return;
      if (event.source !== iframeRef.current?.contentWindow) return;
      const data = event.data as { type?: unknown } | null;
      if (!data || typeof data !== "object" || data.type !== GLOBAL_PARAMS_READY) return;
      iframeRef.current?.contentWindow?.postMessage(
        { type: GLOBAL_PARAMS_MESSAGE, params: globalParamsRef.current },
        window.location.origin,
      );
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  // Push updates after the app is live. The initial value is covered by the
  // ready handshake (the iframe may not be listening yet on first render); this
  // covers later changes while mounted.
  useEffect(() => {
    iframeRef.current?.contentWindow?.postMessage(
      { type: GLOBAL_PARAMS_MESSAGE, params: globalParams },
      window.location.origin,
    );
  }, [globalParams]);

  // Ask Rome on the app's page (docs/domains/chats.md#comment). In a chat's
  // workspace the tab tells its page that the chat takes comments, and hands
  // each comment added there to the chat, named by the app and the page. A
  // chat not made yet takes none: its draft would not keep them. Its first
  // message makes it, and the page is told then.
  const eventBus = useWorkspaceEventBus();
  const takesComments = eventBus !== null && Boolean(sessionId) && chatTakesComments;
  // What the page is told: no comments, comments on text alone, or on pictures too.
  const takes = !takesComments ? "none" : textOnly ? "text" : "all";
  const takesRef = useRef<keyof typeof ASK_ROME_ANSWERS>(takes);
  takesRef.current = takes;
  const nameRef = useRef(frameTitle);
  nameRef.current = frameTitle;
  useEffect(() => {
    if (!eventBus) return;
    function onMessage(event: MessageEvent) {
      const frame = iframeRef.current?.contentWindow;
      if (event.origin !== window.location.origin || !frame || event.source !== frame) return;
      const data = event.data as {
        type?: unknown;
        quote?: unknown;
        note?: unknown;
        picture?: { src?: unknown };
      } | null;
      if (!data || typeof data !== "object" || takesRef.current === "none") return;
      if (data.type === APP_ASK_ROME_READY) {
        frame.postMessage(ASK_ROME_ANSWERS[takesRef.current], window.location.origin);
      } else if (data.type === APP_ASK_ROME_ADD) {
        if (typeof data.quote !== "string" || !data.quote.trim()) return;
        const src = data.picture?.src;
        eventBus?.emit<AskRomeComment>(
          ASK_ROME_COMMENT_EVENT,
          appComment({
            quote: data.quote,
            note: typeof data.note === "string" ? data.note : "",
            app: { appId, name: nameRef.current, page: appPageOf(frame.location) },
            ...(typeof src === "string" ? { picture: { src } } : {}),
          }),
        );
      }
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [eventBus, appId]);
  // A chat made, or left for a new one, while the page is up tells it so.
  const toldRef = useRef(takes);
  useEffect(() => {
    if (toldRef.current === takes) return;
    toldRef.current = takes;
    iframeRef.current?.contentWindow?.postMessage(ASK_ROME_ANSWERS[takes], window.location.origin);
  }, [takes]);

  // An install or rebuild of this app is passed to its page, which reloads the
  // app when its web bundle changed. A reconnect passes one too, in case a
  // change landed while the stream was down. Signed in only: a public-app
  // visitor renders this tab too, and the backend refuses them this stream.
  const { bootstrap: auth } = useAuthStateSnapshot();
  useAppCatalogEvents(appId, hasSession(auth), () => {
    iframeRef.current?.contentWindow?.postMessage(
      { type: APP_CHANGED_MESSAGE },
      window.location.origin,
    );
  });

  useEffect(() => {
    if (!registry || !placementId) return;
    registry.registerApp(placementId, appId, iframeRef.current);
    return () => {
      registry.registerApp(placementId, appId, null);
    };
  }, [registry, placementId, appId]);

  // Widget renders are counted from this parent window. The iframe loads the
  // same SPA but never loads GA there, so a render is an
  // event, not a page view. Keyed to the mount — an agent retarget arrives as
  // a new placement id, i.e. a fresh mount and a fresh event.
  useEffect(() => {
    trackWidgetRender(appId);
  }, [appId]);

  return (
    <div className="relative h-full w-full">
      <iframe
        ref={iframeRef}
        title={frameTitle}
        src={src}
        className="block h-full w-full border-0"
      />
      {dragging && <div className="absolute inset-0 z-10" />}
    </div>
  );
}
